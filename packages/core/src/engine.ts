import { SchemaHistory, UNKNOWN_SCHEMA } from './history.js';
import { getAdapter } from './parser/index.js';
import { SqlParseError } from './parser/error.js';
import { lex, type RawStatement } from './parser/lexer.js';
import { classifyMysqlOps, worst } from './mysql-online-ddl.js';
import { DEFAULT_MAX_LOCK_TIMEOUT, timeoutMs } from './lock-timeout.js';
import { expandPlaceholders, findPlaceholder, validatePlaceholders, type Expanded } from './placeholders.js';
import { blocksWriters } from './rules/postgres.js';
import { INVALID_SUPPRESSION, PARSE_ERROR, RULE_IDS, RULES, UNCHECKED_STATEMENT } from './rules/index.js';
import type { Finding, HeldLock, RuleContext } from './rules/types.js';
import { collectDirectives } from './suppressions.js';
import type { Diagnostic, IgnoredFinding, LintOptions, LintResult, LockImpact, RuleSetting, Severity, Statement, Verdict } from './types.js';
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

const PERFORMANCE_ONLY = new Set(RULES.filter((r) => r.performanceOnly).map((r) => r.id));
const FIXED_SEVERITY = new Set(RULES.filter((r) => r.fixedSeverity).map((r) => r.id));

/** Throws on unknown rules or values, so a typo cannot silently disable a check. */
export function validateRuleSettings(rules: Record<string, unknown>): Record<string, RuleSetting> {
  const out: Record<string, RuleSetting> = Object.create(null) as Record<string, RuleSetting>;
  for (const [id, value] of Object.entries(rules)) {
    if (!RULE_IDS.includes(id)) throw new Error(`Unknown rule in configuration${/^(?:mysql|pg|sql)\/[a-z-]{1,50}$/.test(id) ? `: ${id}` : ''}. "lock-lint rules" lists them.`);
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
    if (id === LOCK_TIMEOUT_RULE) lockTimeoutLimitOf(value as RuleSetting);
    out[id] = value as RuleSetting;
  }
  return out;
}

const LOCK_TIMEOUT_RULE = 'pg/missing-lock-timeout';

/** The longest lock_timeout that is accepted. Throws, because a typo would otherwise loosen the check. */
function lockTimeoutLimitOf(setting: RuleSetting | undefined): number {
  const options = Array.isArray(setting) ? (setting[1] ?? {}) : {};
  if (Object.keys(options).some((k) => k !== 'maxTimeout')) throw new Error(`${LOCK_TIMEOUT_RULE} has one option: maxTimeout.`);
  const { maxTimeout } = options;
  if (maxTimeout === undefined) return DEFAULT_MAX_LOCK_TIMEOUT;
  const ms = typeof maxTimeout === 'string' || typeof maxTimeout === 'number' ? timeoutMs(String(maxTimeout)) : undefined;
  if (ms === undefined) throw new Error(`maxTimeout of ${LOCK_TIMEOUT_RULE} must be a time above 0, for example "5s" or "500ms". A number means milliseconds.`);
  return ms;
}

/** 'maybe': only SET LOCAL has it, and nobody knows whether there is a transaction. */
function timeoutState({ timeout, localTimeout }: SessionState, inTransaction: boolean, limit: number): boolean | 'maybe' {
  const fits = (ms: number | undefined): boolean => ms !== undefined && ms <= limit;
  if (!localTimeout) return fits(timeout);
  if (inTransaction || !fits(localTimeout.ms)) return fits(localTimeout.ms);
  return fits(timeout) || 'maybe';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function lint(source: string, options: LintOptions): LintResult {
  if (source.length > MAX_INPUT_LENGTH) throw new Error(`The input is larger than ${MAX_INPUT_LENGTH} characters.`);
  const { dialect } = options;
  const mode = options.mode ?? 'migration';
  const { version, text: versionText } = resolveVersion(dialect, options.version);
  const settings = validateRuleSettings(options.rules ?? {});
  const history = options.history ?? new SchemaHistory();
  history.startFile(dialect);
  const adapter = getAdapter(dialect);
  const expanded = expandPlaceholders(source, validatePlaceholders(options.placeholders), MAX_INPUT_LENGTH);
  const { sql } = expanded;
  const position = new Positions(source, expanded);

  const { statements, comments } = lex(
    sql,
    dialect,
    { version, given: options.version !== undefined },
    options.runner === undefined || options.runnerAssumed ? 'unknown' : options.runner === 'drizzle' ? 'split' : 'comment',
  );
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
  /** Apart from the tables, so that a sequence never vouches for a table of the same name. */
  const newSequences = new Set<string>();
  /** Columns that this file adds to existing tables. */
  const newColumns = new Map<string, Set<string>>();
  const diagnostics: Diagnostic[] = [];
  const ignored: IgnoredFinding[] = [];
  const merged = new Map<string, Diagnostic>();
  let accepted = false;
  let uncertain = false;

  const report = (ruleId: string, defaultSeverity: Severity, f: Finding, end: number, raw?: RawStatement): void => {
    const setting = settings[ruleId];
    const configured = Array.isArray(setting) ? setting[0] : setting;
    if (configured === 'off') {
      // Unlike a rule, this one says what the verdict is worth.
      uncertain ||= ruleId === UNCHECKED_STATEMENT;
      return;
    }
    const mayBeNew = f.table !== undefined && newTables.get(history.resolve(f.table)) === 'maybe';
    const own = f.severity ?? defaultSeverity;
    const natural = mayBeNew && !FIXED_SEVERITY.has(ruleId) ? LOWER[own] : own;
    const severity = configured ?? natural;
    const start = position.at(f.offset);
    // Hiding a finding does not remove what it is about.
    const matters = !PERFORMANCE_ONLY.has(ruleId) && (natural !== 'info' || f.acknowledged === true || ruleId === PARSE_ERROR || ruleId === UNCHECKED_STATEMENT);
    if (raw && isSuppressed(ruleId, raw, f.offset)) {
      ignored.push({ ruleId, line: start.line, message: f.message });
      accepted ||= matters;
      return;
    }
    const acknowledged = f.acknowledged === true || (configured === 'info' && natural !== 'info' && matters);
    accepted ||= acknowledged;
    uncertain ||= mayBeNew && own !== 'info' && natural === 'info';

    const key = f.merge === undefined ? undefined : `${ruleId}\0${severity}\0${f.merge}`;
    const earlier = key === undefined ? undefined : merged.get(key);
    if (earlier) {
      const lines = earlier.alsoLines ?? [];
      if (!earlier.alsoLines) earlier.safeRewriteGuide = { ...earlier.safeRewriteGuide, steps: [...earlier.safeRewriteGuide.steps, 'Do the same on the other lines that this finding names.'] };
      if (lines.length < MAX_MERGED) {
        if (start.line !== (lines.at(-1) ?? earlier.line)) earlier.alsoLines = [...lines, start.line];
        return;
      }
    }
    const stop = position.at(Math.max(end, f.offset));
    const diagnostic: Diagnostic = {
      ruleId,
      severity,
      message: f.message,
      reason: mayBeNew ? `${f.reason} ${MAYBE_NEW}` : f.reason,
      line: start.line,
      column: start.column,
      endLine: stop.line,
      endColumn: stop.column,
      lockImpact: f.lockImpact,
      safeRewriteGuide: f.safeRewriteGuide,
      ...(acknowledged ? { acknowledged: true } : {}),
    };
    diagnostics.push(diagnostic);
    if (key !== undefined) merged.set(key, diagnostic);
  };
  const parseError = (raw: RawStatement, reason: string, offset: number): void => {
    const placeholder = placeholderIn(raw, sql);
    const finding = parseErrorFinding(placeholder === undefined ? reason : placeholderReason(placeholder), offset);
    report(PARSE_ERROR, 'error', finding, raw.end, raw);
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
  const lockTimeoutLimit = lockTimeoutLimitOf(settings[LOCK_TIMEOUT_RULE]);
  // What the tool does counts only where nobody has set it. Such a tool does not know the comments of the others.
  const runner = dialect === 'postgres' && mode === 'migration' && options.singleTransaction === undefined ? options.runner : undefined;
  // PostgreSQL runs a query of several statements as one transaction, and starts a new one after a COMMIT in it.
  const implicit = runner === 'prisma' && statements.length > 1;
  const singleTransaction = runner === undefined ? options.singleTransaction : runner !== 'prisma' || implicit;
  const mayBeWrapped = dialect === 'postgres' && mode === 'migration' && (runner !== undefined || !comments.some((c) => OPTS_OUT.test(c.text)));
  /** A foreign key passes changes on, so an UPDATE or DELETE can reach other tables. */
  let cascades = false;
  let assumedTransaction = mayBeWrapped && singleTransaction === true;
  // CONCURRENTLY fails in a transaction, so a file with it is not wrapped in one.
  // A comment that contradicts the setting does not hide what it is about.
  const optedOut = !mayBeWrapped && dialect === 'postgres' && mode === 'migration' && options.singleTransaction === true;
  let maybeTransaction = (optedOut || (mayBeWrapped && singleTransaction === undefined)) && !/\bconcurrently\b/i.test(sql);
  let inTransaction = assumedTransaction;
  let heldLocks: HeldLock[] = [];
  let untilCommit: string[] = [];
  /** The BEGIN that nothing has ended yet. */
  let openedBy: RawStatement | undefined;
  const savedModes = new Set<string>();
  let session: SessionState = { timeout: undefined, localTimeout: undefined, schema: undefined };
  let beforeTransaction = session;
  let schemaBeforeLocal: { name: string | undefined } | undefined;
  let foreignKeyChecks = true;

  const parsed = new Map<number, Statement>();
  const parse = (index: number): Statement => {
    const stmt = parsed.get(index) ?? adapter.parse(statements[index]!, sql);
    parsed.set(index, stmt);
    return stmt;
  };
  const following = (index: number, count: number): Statement[] => {
    const out: Statement[] = [];
    for (let i = index + 1; i < statements.length && out.length < count; i++) {
      if (statements[i]!.error) break;
      try {
        out.push(parse(i));
      } catch {
        break;
      }
    }
    return out;
  };

  for (const [index, raw] of statements.entries()) {
    if (raw.error) {
      parseError(raw, `${raw.error.reason} The rest of this statement cannot be analyzed.`, raw.error.offset);
      continue;
    }
    let stmt: Statement;
    try {
      stmt = parse(index);
      parsed.delete(index);
    } catch (e) {
      // Anything unexpected is reported too: an internal failure must not look like a clean file.
      const known = e instanceof SqlParseError;
      parseError(raw, known ? e.reason : 'The parser failed on this statement.', (known ? e.offset : undefined) ?? raw.start);
      continue;
    }
    for (const u of stmt.unanalyzed) parseError(raw, u.reason, u.offset);
    const open = raw.tokens.find((t) => (t.type === 'string' || t.type === 'quoted') && findPlaceholder(t.raw) !== undefined);
    // The value could end the string.
    if (open) stmt.unchecked.push({ offset: open.start, what: 'A string or quoted name with a ${placeholder} of unknown value' });
    if (cascades && stmt.facts.some((f) => f.fact === 'dml')) stmt.unchecked.push({ offset: stmt.offset, what: 'What a new foreign key with ON DELETE or ON UPDATE passes on' });
    for (const op of stmt.ops) {
      if (op.op === 'rename_index' && !history.isKnownIndex(op.from)) stmt.unchecked.push({ offset: op.offset, what: 'ALTER INDEX ... RENAME, which also renames a table of that name,' });
    }
    for (const u of stmt.unchecked) {
      if (u.constraint !== undefined && u.table !== undefined && history.isHelperCheck(u.table, u.constraint)) continue;
      if (u.table !== undefined && newTables.get(history.resolve(u.table)) === 'new') continue;
      if (u.sequence !== undefined && newSequences.has(history.resolve(u.sequence))) continue;
      report(UNCHECKED_STATEMENT, 'info', uncheckedFinding(u.what, u.offset), raw.end, raw);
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
        isNewColumn: (t, c) => newColumns.get(history.resolve(t))?.has(history.key(c)) === true,
        isNewIndex: (n) => newIndexes.has(n),
        inTransaction,
        assumedTransaction,
        runner,
        maybeTransaction,
        optedOut,
        heldLocks,
        following: (count) => following(index, count),
        isDown: options.isDown === true,
        lockTimeoutSet: timeoutState(session, inTransaction, lockTimeoutLimit),
        lockTimeoutLimit,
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
        report(rule.id, rule.severity, f, raw.end, raw);
      }
    }

    if ((inTransaction || maybeTransaction) && heldLocks.length < MAX_HELD_LOCKS) {
      // A lock on a dropped table blocks nobody who still needs the table.
      const locks = stmt.locks.filter((l) => blocksWriters(l.lock) && l.what !== 'DROP TABLE' && newTables.get(history.resolve(l.table)) !== 'new');
      if (locks.length > 0) heldLocks = [...heldLocks, ...locks];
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
        newColumns.delete(from);
        newColumns.delete(to);
      }
      if (op.op === 'link_tables' && op.tables.some((t) => newTables.get(history.resolve(t)) !== 'new')) {
        // Other new tables may be linked to these, so none of them can be told apart any more.
        newTables.clear();
      }
      if (op.op === 'add_constraint' && op.cascades && newTables.get(history.resolve(op.table)) !== 'new') cascades = true;
      if (op.op === 'drop_table') for (const t of op.tables) newTables.delete(history.resolve(t));
      history.apply(op);
      if (op.op === 'create_sequence') newSequences.add(history.resolve(op.name));
      else if (/^(drop|rename)_/.test(op.op)) newSequences.clear();
      if (op.op === 'add_column' && !op.ifNotExists) {
        const table = history.resolve(op.table);
        newColumns.set(table, (newColumns.get(table) ?? new Set()).add(history.key(op.column)));
      } else if (op.op === 'drop_column' || op.op === 'rename_column' || (op.op === 'change_type' && op.newName !== undefined)) {
        // The name can now stand for another column.
        newColumns.get(history.resolve(op.table))?.delete(history.key(op.column));
      }
      if (op.op === 'create_table') {
        if (op.untilCommit) untilCommit.push(op.table);
        const table = history.resolve(op.table);
        if (!newTables.has(table)) newTables.set(table, op.ifNotExists ? 'maybe' : 'new');
      } else if (op.op === 'create_index' && op.name && newTables.get(history.resolve(op.table)) === 'new') newIndexes.add(op.name);
    }
    if (stmt.mysqlAlter && instant) history.countRowVersion(stmt.mysqlAlter.table);

    const useSchema = (name: string | undefined): void => {
      session = { ...session, schema: name };
      history.useSchema(name);
      newIndexes.clear();
      newSequences.clear();
    };
    const undo = (state: SessionState): void => {
      // PostgreSQL also takes back the tables of the transaction and everything it set.
      newTables.clear();
      newColumns.clear();
      history.clear();
      session = state;
      useSchema(state.schema);
    };
    const dropCommitted = (): void => {
      if (untilCommit.length === 0) return;
      for (const t of untilCommit) newTables.delete(history.resolve(t));
      history.apply({ op: 'drop_table', tables: untilCommit, offset: raw.start });
      untilCommit = [];
    };
    // Outside of a transaction the statement commits by itself.
    if (!inTransaction) dropCommitted();
    for (const s of stmt.session) {
      if (s.effect === 'begin') {
        if (!inTransaction) beforeTransaction = session;
        inTransaction = true;
        openedBy = raw;
        assumedTransaction = false;
        if (maybeTransaction) heldLocks = [];
        maybeTransaction = false;
      } else if (s.effect === 'end') {
        dropCommitted();
        inTransaction = implicit;
        openedBy = undefined;
        assumedTransaction = implicit;
        maybeTransaction = false;
        heldLocks = [];
        if (s.rollback) undo(beforeTransaction);
        else if (schemaBeforeLocal) useSchema(schemaBeforeLocal.name);
        schemaBeforeLocal = undefined;
        session = { ...session, localTimeout: undefined };
      } else if (s.effect === 'rollback_to') undo({ ...session, timeout: undefined, localTimeout: undefined });
      else if (s.effect === 'schema') {
        if (s.byRole && session.schema !== undefined && session.schema !== UNKNOWN_SCHEMA) continue;
        if (s.local) schemaBeforeLocal ??= { name: session.schema };
        else schemaBeforeLocal = undefined;
        useSchema(s.name);
      } else if (s.effect === 'foreign_key_checks') foreignKeyChecks = s.enabled;
      else if (s.effect === 'discard') {
        history.dropTemporary();
        untilCommit = [];
        if (s.all) {
          session = { timeout: undefined, localTimeout: undefined, schema: undefined };
          useSchema(undefined);
        }
      } else if (s.effect === 'variable') {
        // Escapes are not resolved here, and for the server "ö" and "o" are the same letter.
        if (!/^[\x20-\x5b\x5d-\x7e]*$/.test(s.name)) savedModes.clear();
        else if (s.saves) savedModes.add(s.name);
        else savedModes.delete(s.name);
      } else if (s.effect === 'restore_sql_mode') {
        if (!savedModes.has(s.name)) parseError(raw, s.reason, s.offset);
      }
      else if (s.local) session = { ...session, localTimeout: { ms: s.ms } };
      else session = { ...session, timeout: s.ms, localTimeout: undefined };
    }
  }

  if (openedBy) report(UNCHECKED_STATEMENT, 'info', uncheckedFinding('A transaction that is still open at the end of the file', openedBy.start), openedBy.end, openedBy);

  diagnostics.sort((a, b) => a.line - b.line || a.column - b.column || a.ruleId.localeCompare(b.ruleId));
  return { dialect, version: versionText, statements: statements.length, verdict: verdictOf(diagnostics, accepted, uncertain), diagnostics, ignored };
}

interface SessionState {
  /** Milliseconds. Undefined: none. */
  timeout: number | undefined;
  /** SET LOCAL, which wins until the end of the transaction. */
  localTimeout: { ms: number | undefined } | undefined;
  schema: string | undefined;
}

const LOWER = { error: 'warning', warning: 'info', info: 'info' } as const;
const MAYBE_NEW =
  'Lowered by one level, because this file creates the table if it does not exist yet. If it does exist, the finding applies in full.';

/** Longer lists help nobody, so the next finding starts a new one. */
const MAX_MERGED = 100;
const MAX_HELD_LOCKS = 1000;
/** Comments with which migration tools run a file outside of a transaction. */
const OPTS_OUT =
  /^\s*(?:lock-lint-no-transaction\b|\+goose\s+NO\s+TRANSACTION\b|migrate:up\b.*\btransaction:\s*false\b|\+migrate\s+Up\b.*\bnotransaction\b|atlas:txmode\s+none\b)/i;

/** accepted: hidden or lowered by a person. uncertain: lowered, because the table may be new. */
function verdictOf(diagnostics: Diagnostic[], accepted: boolean, uncertain: boolean): Verdict {
  if (diagnostics.some((d) => d.severity !== 'info' || d.ruleId === PARSE_ERROR)) return 'unsafe';
  if (uncertain || diagnostics.some((d) => d.ruleId === UNCHECKED_STATEMENT)) return 'unchecked';
  return accepted ? 'acknowledged' : 'safe';
}

/** ${name} outside of strings. */
function placeholderIn(raw: RawStatement, sql: string): string | undefined {
  let from = raw.start;
  let text = '';
  for (const t of raw.tokens) {
    if (t.type !== 'string') continue;
    text += `${sql.slice(from, t.start)} `;
    from = t.end;
  }
  return findPlaceholder(text + sql.slice(from, raw.error ? Math.min(raw.end, raw.error.offset + 200) : raw.end));
}

const placeholderReason = (name: string): string =>
  `The value of ${name} is not known. Set it under "placeholders" in .locklintrc.json, or pass --placeholder name=value.`;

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
    reason: 'The syntax is valid, but this linter knows nothing about its locks and effects. Nothing found here does not mean that it is safe.',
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

  /** expanded: maps offsets of the text that was linted back to sql. */
  constructor(
    sql: string,
    private readonly expanded: Expanded,
  ) {
    for (let i = sql.indexOf('\n'); i !== -1; i = sql.indexOf('\n', i + 1)) this.starts.push(i + 1);
  }

  /** 0-based line. */
  lineOf(linted: number): number {
    const offset = this.expanded.original(linted);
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
    return { line: line + 1, column: this.expanded.original(offset) - this.starts[line]! + 1 };
  }
}
