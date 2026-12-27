import { SchemaHistory } from './history.js';
import { getAdapter } from './parser/index.js';
import { SqlParseError } from './parser/error.js';
import { lex, type RawStatement } from './parser/lexer.js';
import { classifyMysqlOps, worst } from './mysql-online-ddl.js';
import { INVALID_SUPPRESSION, PARSE_ERROR, RULE_IDS, RULES, UNCHECKED_STATEMENT } from './rules/index.js';
import type { Finding, RuleContext } from './rules/types.js';
import { collectDirectives } from './suppressions.js';
import type { Diagnostic, LintOptions, LintResult, LockImpact, RuleSetting, Severity, Statement, Verdict } from './types.js';
import { resolveVersion, type Version } from './version.js';

/** Largest input accepted, in UTF-16 code units. */
export const MAX_INPUT_LENGTH = 10_000_000;

const UNKNOWN_IMPACT: LockImpact = {
  level: 'UNKNOWN',
  blocksReads: false,
  blocksWrites: false,
  tableRewrite: 'possible',
  summary: 'Not analyzed, so the lock impact is unknown. Do not treat this statement as safe.',
};

const FIXED_SEVERITY = new Set(RULES.filter((r) => r.fixedSeverity).map((r) => r.id));

/** Throws on unknown rules or values, so a typo cannot silently disable a check. */
export function validateRuleSettings(rules: Record<string, unknown>): Record<string, RuleSetting> {
  const out: Record<string, RuleSetting> = Object.create(null) as Record<string, RuleSetting>;
  for (const [id, value] of Object.entries(rules)) {
    if (!RULE_IDS.includes(id)) throw new Error(`Unknown rule in configuration: ${JSON.stringify(id.slice(0, 80))}.`);
    const severity: unknown = Array.isArray(value) ? value[0] : value;
    if (severity !== 'off' && severity !== 'error' && severity !== 'warning' && severity !== 'info') {
      throw new Error(`Invalid setting for ${id}. Use "off", "error", "warning" or "info".`);
    }
    if (id === PARSE_ERROR && severity === 'off') {
      throw new Error('PARSE_ERROR cannot be switched off, because unparsed SQL would look safe. Use "warning" instead.');
    }
    if (FIXED_SEVERITY.has(id) && (severity === 'warning' || severity === 'info')) {
      throw new Error(`${id} is always an error. Switch it "off" or use an ignore comment.`);
    }
    if (Array.isArray(value) && (value.length > 2 || (value[1] !== undefined && !isPlainObject(value[1])))) {
      throw new Error(`Invalid options for ${id}. Use ["severity", { ... }].`);
    }
    out[id] = value as RuleSetting;
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function lint(sql: string, options: LintOptions): LintResult {
  if (sql.length > MAX_INPUT_LENGTH) throw new Error(`The input is larger than ${MAX_INPUT_LENGTH} characters.`);
  const { dialect } = options;
  const mode = options.mode ?? 'migration';
  const { version, text: versionText } = resolveVersion(dialect, options.version);
  const settings = validateRuleSettings(options.rules ?? {});
  const history = options.history ?? new SchemaHistory();
  history.startFile(dialect);
  const adapter = getAdapter(dialect);
  const position = new Positions(sql);

  const { statements, comments } = lex(sql, dialect, { version, given: options.version !== undefined });
  const { directives, problems } = collectDirectives(comments, (o) => position.lineOf(o), statements);
  const suppressed = new Map<RawStatement, Map<number, Set<string>>>();
  for (const d of directives) {
    const lines = suppressed.get(d.statement) ?? new Map<number, Set<string>>();
    suppressed.set(d.statement, lines);
    const rules = lines.get(d.targetLine) ?? new Set();
    for (const r of d.rules) rules.add(r);
    lines.set(d.targetLine, rules);
  }
  const isSuppressed = (ruleId: string, stmt: RawStatement, offset: number): boolean => {
    const lines = suppressed.get(stmt);
    return Boolean(lines?.get(position.lineOf(offset))?.has(ruleId) || lines?.get(position.lineOf(stmt.start))?.has(ruleId));
  };

  /** Tables created in this file. 'maybe': only if they did not exist before. */
  const newTables = new Map<string, 'new' | 'maybe'>();
  const newIndexes = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const report = (ruleId: string, defaultSeverity: Severity, f: Finding, end: number): void => {
    const setting = settings[ruleId];
    const configured = Array.isArray(setting) ? setting[0] : setting;
    if (configured === 'off') return;
    const mayBeNew = f.table !== undefined && newTables.get(history.resolve(f.table)) === 'maybe';
    const severity = f.severity ?? defaultSeverity;
    const start = position.at(f.offset);
    const stop = position.at(Math.max(end, f.offset));
    diagnostics.push({
      ruleId,
      severity: configured ?? (mayBeNew && !FIXED_SEVERITY.has(ruleId) ? LOWER[severity] : severity),
      message: f.message,
      reason: mayBeNew ? `${f.reason} ${MAYBE_NEW}` : f.reason,
      line: start.line,
      column: start.column,
      endLine: stop.line,
      endColumn: stop.column,
      lockImpact: f.lockImpact,
      safeRewriteGuide: f.safeRewriteGuide,
    });
  };
  const parseError = (raw: RawStatement, reason: string, offset: number): void => {
    if (isSuppressed(PARSE_ERROR, raw, offset)) return;
    report(PARSE_ERROR, 'error', parseErrorFinding(reason, offset), raw.end);
  };

  for (const p of problems) {
    report(
      INVALID_SUPPRESSION,
      'warning',
      {
        offset: p.offset,
        message: p.message,
        reason: 'The comment has no effect as written, so the finding it should hide is still reported.',
        lockImpact: { ...UNKNOWN_IMPACT, tableRewrite: false, level: 'NONE', summary: 'A comment takes no lock.' },
        safeRewriteGuide: {
          summary: 'Name one or more existing rules, then a colon and the reason.',
          steps: ['Fix the rule name in the comment.'],
          sql: '-- lock-lint-ignore pg/require-concurrent-index: new empty table',
        },
      },
      p.end,
    );
  }

  const memos = new Map<string, Map<string, unknown>>();
  let inTransaction = false;
  let session: SessionState = { timeout: false, localTimeout: false, schema: undefined };
  let beforeTransaction = session;
  let schemaBeforeLocal: { name: string | undefined } | undefined;
  let foreignKeyChecks = true;

  for (const raw of statements) {
    if (raw.error) {
      parseError(raw, `${raw.error.reason} The rest of this statement cannot be analyzed.`, raw.error.offset);
      continue;
    }
    let stmt: Statement;
    try {
      stmt = adapter.parse(raw, sql);
    } catch (e) {
      // Anything unexpected is reported too: an internal failure must not look like a clean file.
      const known = e instanceof SqlParseError;
      parseError(raw, known ? e.reason : 'The parser failed on this statement.', (known ? e.offset : undefined) ?? raw.start);
      continue;
    }
    for (const u of stmt.unanalyzed) parseError(raw, u.reason, u.offset);
    for (const u of stmt.unchecked) {
      if (!isSuppressed(UNCHECKED_STATEMENT, raw, u.offset)) report(UNCHECKED_STATEMENT, 'info', uncheckedFinding(u.what, u.offset), raw.end);
    }
    const reported = new Set<number>();

    for (const rule of RULES) {
      if (!rule.dialects.includes(dialect) || (mode === 'query' && rule.migrationOnly)) continue;
      const setting = settings[rule.id];
      if (setting === 'off') continue;
      const memo = memos.get(rule.id) ?? new Map<string, unknown>();
      memos.set(rule.id, memo);
      const ctx: RuleContext = {
        version,
        versionText,
        versionGiven: options.version !== undefined,
        mode,
        history,
        reported,
        isNewTable: (t) => newTables.get(history.resolve(t)) === 'new',
        isNewIndex: (n) => newIndexes.has(n),
        inTransaction,
        lockTimeoutSet: session.timeout || (session.localTimeout && (inTransaction || 'maybe')),
        foreignKeyChecks,
        isSuppressed: (offset) => isSuppressed(rule.id, raw, offset),
        memo,
        options: Array.isArray(setting) ? setting[1] : {},
      };
      let findings: Finding[];
      try {
        findings = rule.check(stmt, ctx);
      } catch {
        parseError(raw, `The rule ${rule.id} failed on this statement.`, raw.start);
        continue;
      }
      for (const f of findings) {
        reported.add(f.offset);
        if (!isSuppressed(rule.id, raw, f.offset)) report(rule.id, rule.severity, f, raw.end);
      }
    }

    const instant = stmt.mysqlAlter !== undefined && usesInstant(stmt, version, history);
    for (const op of stmt.ops) {
      if (op.op === 'mysql_other') {
        if (stmt.mysqlAlter) history.applyMysql(stmt.mysqlAlter.table, op);
        continue;
      }
      // Resolved after the statement was applied, because a temporary table changes what its name means.
      if (op.op === 'rename_table') {
        const from = history.resolve(op.from);
        const to = history.resolve(op.to);
        const state = newTables.get(from);
        newTables.delete(from);
        newTables.delete(to);
        if (state) newTables.set(to, state);
      }
      if (op.op === 'drop_table') for (const t of op.tables) newTables.delete(history.resolve(t));
      history.apply(op);
      if (op.op === 'create_table') {
        const table = history.resolve(op.table);
        if (!newTables.has(table)) newTables.set(table, op.ifNotExists ? 'maybe' : 'new');
      } else if (op.op === 'create_index' && op.name && newTables.get(history.resolve(op.table)) === 'new') newIndexes.add(op.name);
    }
    if (stmt.mysqlAlter && instant) history.countRowVersion(stmt.mysqlAlter.table);

    const useSchema = (name: string | undefined): void => {
      session = { ...session, schema: name };
      history.useSchema(name);
      newIndexes.clear();
    };
    const undo = (state: SessionState): void => {
      // PostgreSQL also takes back the tables of the transaction and everything it set.
      newTables.clear();
      history.clear();
      session = state;
      useSchema(state.schema);
    };
    for (const s of stmt.session) {
      if (s.effect === 'begin') {
        inTransaction = true;
        beforeTransaction = session;
      } else if (s.effect === 'end') {
        inTransaction = false;
        if (s.rollback) undo(beforeTransaction);
        else if (schemaBeforeLocal) useSchema(schemaBeforeLocal.name);
        schemaBeforeLocal = undefined;
        session = { ...session, localTimeout: false };
      } else if (s.effect === 'rollback_to') undo({ ...session, timeout: false, localTimeout: false });
      else if (s.effect === 'schema') {
        if (s.local) schemaBeforeLocal ??= { name: session.schema };
        else schemaBeforeLocal = undefined;
        useSchema(s.name);
      } else if (s.effect === 'foreign_key_checks') foreignKeyChecks = s.enabled;
      else if (s.local) session = { ...session, localTimeout: s.enabled };
      else session = { ...session, timeout: s.enabled, localTimeout: s.enabled && session.localTimeout };
    }
  }

  diagnostics.sort((a, b) => a.line - b.line || a.column - b.column || a.ruleId.localeCompare(b.ruleId));
  return { dialect, version: versionText, statements: statements.length, verdict: verdictOf(diagnostics), diagnostics };
}

interface SessionState {
  timeout: boolean;
  localTimeout: boolean;
  schema: string | undefined;
}

const LOWER = { error: 'warning', warning: 'info', info: 'info' } as const;
const MAYBE_NEW =
  'Lowered by one level, because this file creates the table if it does not exist yet. If it does exist, the finding applies in full.';

function verdictOf(diagnostics: Diagnostic[]): Verdict {
  if (diagnostics.some((d) => d.severity !== 'info' || d.ruleId === PARSE_ERROR)) return 'unsafe';
  return diagnostics.some((d) => d.ruleId === UNCHECKED_STATEMENT) ? 'unchecked' : 'safe';
}

function usesInstant(stmt: Statement, version: Version, history: SchemaHistory): boolean {
  const { table, clause } = stmt.mysqlAlter!;
  if (/^(INPLACE|COPY)$/.test(clause.algorithm ?? '')) return false;
  if (!stmt.ops.some((op) => op.op === 'add_column' || op.op === 'drop_column')) return false;
  return worst(classifyMysqlOps(stmt.ops, table, version, history)) === 'instant';
}

function uncheckedFinding(what: string, offset: number): Finding {
  return {
    offset,
    message: `${what} is not covered by any rule.`,
    reason: 'The syntax is valid, but this linter knows nothing about its locks. Nothing found here does not mean that it is safe.',
    lockImpact: { ...UNKNOWN_IMPACT, summary: 'Not checked, so the lock impact is unknown.' },
    safeRewriteGuide: {
      summary: 'Review the locks and the duration of this statement by hand. There is nothing to rewrite.',
      steps: ['Look up the statement in the manual of your database version.', 'After the review add: -- lock-lint-ignore UNCHECKED_STATEMENT: reviewed by <name>'],
    },
  };
}

/** Stands for a file that could not be read at all, so that it is not left out of the report. */
export function notChecked(reason: string): Diagnostic {
  return {
    ruleId: PARSE_ERROR,
    severity: 'error',
    line: 1,
    column: 1,
    endLine: 1,
    endColumn: 1,
    reason: 'Nothing is known about its content.',
    lockImpact: UNKNOWN_IMPACT,
    message: 'This file was not checked.',
    safeRewriteGuide: { summary: reason, steps: ['Pass the real file or directory to the linter.'] },
  };
}

function parseErrorFinding(reason: string, offset: number): Finding {
  return {
    offset,
    message: 'This statement could not be fully analyzed.',
    reason,
    lockImpact: UNKNOWN_IMPACT,
    safeRewriteGuide: {
      summary: 'Fix the syntax, or review the statement by hand. It was not checked.',
      steps: [
        'Check that the dialect option matches the file.',
        'Fix the syntax error at the reported position.',
        'If the SQL is valid but unsupported, review it by hand and add: -- lock-lint-ignore PARSE_ERROR: reviewed by <name>',
      ],
    },
  };
}

class Positions {
  private readonly starts: number[] = [0];

  constructor(sql: string) {
    for (let i = sql.indexOf('\n'); i !== -1; i = sql.indexOf('\n', i + 1)) this.starts.push(i + 1);
  }

  /** 0-based line. */
  lineOf(offset: number): number {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  at(offset: number): { line: number; column: number } {
    const line = this.lineOf(offset);
    return { line: line + 1, column: offset - this.starts[line]! + 1 };
  }
}
