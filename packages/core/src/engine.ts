import { SchemaHistory } from './history.js';
import { getAdapter } from './parser/index.js';
import { SqlParseError } from './parser/error.js';
import { lex, type RawStatement } from './parser/lexer.js';
import { INVALID_SUPPRESSION, PARSE_ERROR, RULE_IDS, RULES } from './rules/index.js';
import type { Finding, RuleContext } from './rules/types.js';
import { collectDirectives } from './suppressions.js';
import type { Diagnostic, LintOptions, LintResult, LockImpact, RuleSetting, Severity, Statement } from './types.js';
import { resolveVersion } from './version.js';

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
  const adapter = getAdapter(dialect);
  const position = new Positions(sql);

  const { statements, comments } = lex(sql, dialect);
  const { directives, problems } = collectDirectives(comments, (o) => position.lineOf(o), codeLines(statements, position));
  const suppressed = new Map<number, Set<string>>();
  for (const d of directives) {
    const rules = suppressed.get(d.targetLine) ?? new Set();
    for (const r of d.rules) rules.add(r);
    suppressed.set(d.targetLine, rules);
  }
  const isSuppressed = (ruleId: string, stmt: RawStatement, offset: number): boolean =>
    Boolean(suppressed.get(position.lineOf(offset))?.has(ruleId) || suppressed.get(position.lineOf(stmt.start))?.has(ruleId));

  const diagnostics: Diagnostic[] = [];
  const report = (ruleId: string, defaultSeverity: Severity, f: Finding, end: number): void => {
    const setting = settings[ruleId];
    const configured = Array.isArray(setting) ? setting[0] : setting;
    if (configured === 'off') return;
    const start = position.at(f.offset);
    const stop = position.at(Math.max(end, f.offset));
    diagnostics.push({
      ruleId,
      severity: configured ?? f.severity ?? defaultSeverity,
      message: f.message,
      reason: f.reason,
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

  const newTables = new Set<string>();
  const newIndexes = new Set<string>();
  const memos = new Map<string, Map<string, unknown>>();
  let inTransaction = false;
  let sessionTimeout = false;
  let localTimeout = false;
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
        isNewTable: (t) => newTables.has(t),
        isNewIndex: (n) => newIndexes.has(n),
        inTransaction,
        lockTimeoutSet: sessionTimeout || localTimeout,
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
        if (!isSuppressed(rule.id, raw, f.offset)) report(rule.id, rule.severity, f, raw.end);
      }
    }

    for (const s of stmt.session) {
      if (s.effect === 'begin') inTransaction = true;
      else if (s.effect === 'end') {
        inTransaction = false;
        localTimeout = false;
      } else if (s.effect === 'foreign_key_checks') foreignKeyChecks = s.enabled;
      else if (s.local) localTimeout = s.enabled;
      else {
        sessionTimeout = s.enabled;
        if (!s.enabled) localTimeout = false;
      }
    }
    for (const op of stmt.ops) {
      if (op.op === 'create_table' && !op.ifNotExists) newTables.add(op.table);
      else if (op.op === 'drop_table') for (const t of op.tables) newTables.delete(t);
      else if (op.op === 'rename_table') {
        if (newTables.delete(op.from)) newTables.add(op.to);
        else newTables.delete(op.to);
      } else if (op.op === 'create_index' && op.name && newTables.has(op.table)) newIndexes.add(op.name);
      history.apply(op);
    }
  }

  diagnostics.sort((a, b) => a.line - b.line || a.column - b.column || a.ruleId.localeCompare(b.ruleId));
  return { dialect, version: versionText, statements: statements.length, diagnostics };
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

function codeLines(statements: RawStatement[], position: Positions): number[] {
  const lines = new Set<number>();
  for (const s of statements) for (const t of s.tokens) lines.add(position.lineOf(t.start));
  return [...lines].sort((a, b) => a - b);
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
