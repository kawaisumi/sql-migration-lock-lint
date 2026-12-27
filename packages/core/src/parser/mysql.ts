import nodeSqlParser from 'node-sql-parser/build/mysql.js';
import { displayName, namePart } from '../sql-text.js';
import type { DdlOp, QueryFact, Statement } from '../types.js';
import { MYSQL_FUNCTIONS } from './builtin-functions.js';
import { Cursor, splitTopLevel } from './cursor.js';
import { SqlParseError } from './error.js';
import { blankNonTokens, type RawStatement, type Token } from './lexer.js';
import { parseAlterTable, parseCreateTable, parseIndexStatement, parseOptimizeTable } from './mysql-ddl.js';
import { isNode, walk, type AstNode } from './walk.js';

const parser = new nodeSqlParser.Parser();

const COMPARISONS = new Set(['=', '<', '>', '<=', '>=', '<=>', 'LIKE', 'IN', 'BETWEEN']);
const AGGREGATES = new Set(['COUNT', 'SUM', 'MIN', 'MAX', 'AVG', 'GROUP_CONCAT', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG']);

const STATEMENT_VERBS = new Set(
  (
    'ALTER ANALYZE BEGIN CALL COMMIT CREATE DEALLOCATE DELETE DESC DESCRIBE DO DROP EXECUTE EXPLAIN GRANT INSERT LOAD LOCK ' +
    'OPTIMIZE PREPARE RENAME REPLACE REVOKE ROLLBACK SAVEPOINT SELECT SET SHOW START TABLE TRUNCATE UNLOCK UPDATE USE VALUES WITH'
  ).split(' '),
);

/** Statements without a rule that take no lock worth reporting, or that only concern rows. */
const HARMLESS =
  /^(?:ALTER (?:VIEW|ALGORITHM|DEFINER|SQL)|ANALYZE|BEGIN|COMMIT|DEALLOCATE|DELETE|DESC|DESCRIBE|DO|DROP (?:VIEW|EVENT|FUNCTION|PROCEDURE|TEMPORARY)|EXPLAIN|GRANT|INSERT|LOAD|RENAME|REPLACE|ROLLBACK|SAVEPOINT|SELECT|SET|SHOW|START TRANSACTION|TABLE|UNLOCK|UPDATE|USE|VALUES|WITH|\()(?: |$)/;

export function parseMysql(raw: RawStatement, sql: string): Statement {
  const stmt: Statement = {
    dialect: 'mysql',
    offset: raw.start,
    end: raw.end,
    ops: [],
    facts: [],
    session: [],
    locks: [],
    tokens: raw.tokens,
    unanalyzed: [],
    unchecked: [],
    noTransaction: [],
    long: [],
  };
  assertSingleStatement(raw);
  collectQuoting(raw, stmt);
  const words = raw.tokens.slice(0, 4).map((t) => (t.type === 'word' ? t.text : ''));

  if (words[0] === 'ALTER' && words[1] === 'TABLE') return Object.assign(stmt, parseAlterTable(raw.tokens, raw.end));
  if (words[0] === 'CREATE' && (words[1] === 'INDEX' || words[2] === 'INDEX') && /^(INDEX|UNIQUE|FULLTEXT|SPATIAL)$/.test(words[1]!)) {
    return Object.assign(stmt, parseIndexStatement(raw.tokens, raw.end));
  }
  if (words[0] === 'DROP' && words[1] === 'INDEX') return Object.assign(stmt, parseIndexStatement(raw.tokens, raw.end));
  if (words[0] === 'DROP' && words[1] === 'TEMPORARY') {
    const c = new Cursor(raw.tokens.slice(2), raw.end);
    if (!c.eat('TABLE')) c.fail('Expected TABLE.');
    c.eat('IF', 'EXISTS');
    const tables = [c.name()];
    while (c.eat(',')) tables.push(c.name());
    if (!c.eat('RESTRICT')) c.eat('CASCADE');
    if (!c.done) c.fail('Unexpected text after the name.');
    stmt.ops.push({ op: 'drop_table', tables, temporary: true, offset: raw.start });
    return stmt;
  }
  if (words[0] === 'TRUNCATE' || (words[0] === 'DROP' && /^(DATABASE|SCHEMA)$/.test(words[1]!))) {
    const c = new Cursor(raw.tokens, raw.end);
    const truncate = c.next().text === 'TRUNCATE';
    if (truncate) c.eat('TABLE');
    else {
      c.next();
      c.eat('IF', 'EXISTS');
    }
    const name = truncate ? c.name() : c.ident();
    if (!c.done) c.fail('Unexpected text after the name.');
    stmt.ops.push(truncate ? { op: 'truncate', tables: [name], offset: raw.start } : { op: 'drop_data', what: 'DROP DATABASE', name, offset: raw.start });
    return stmt;
  }
  if (words[0] === 'OPTIMIZE') {
    const [first, ...others] = parseOptimizeTable(raw.tokens, raw.end);
    if (others.length > 0) stmt.unanalyzed.push({ offset: raw.start, reason: 'Only the first table of OPTIMIZE TABLE is analyzed. Write one statement per table.' });
    return Object.assign(stmt, first);
  }
  if (words[0] === 'CREATE' && (words[1] === 'TABLE' || (words[1] === 'TEMPORARY' && words[2] === 'TABLE'))) {
    const create = parseCreateTable(raw.tokens, raw.end);
    if (create) {
      stmt.ops = [create];
      return stmt;
    }
  }
  if (words[0] === 'USE' && raw.tokens.length === 2) {
    const name = new Cursor(raw.tokens.slice(1), raw.end).ident();
    if (SYSTEM_SCHEMAS.test(name)) stmt.unchecked.push({ offset: raw.start, what: 'A system schema as the default' });
    stmt.session.push({ effect: 'schema', name, local: false });
    return stmt;
  }
  const fkChecks = foreignKeyChecks(raw);
  if (fkChecks !== undefined) stmt.session.push({ effect: 'foreign_key_checks', enabled: fkChecks });
  if (isHarmlessStatement(raw)) return stmt;
  // The library reads "foo = 1" as an assignment, so a typo in the verb could pass.
  if (!STATEMENT_VERBS.has(words[0] ?? '') && raw.tokens[0]?.text !== '(') {
    throw new SqlParseError('Unknown statement. It is malformed or uses syntax this linter does not support.', raw.start);
  }

  const ast = parseWithLibrary(raw, sql);
  if (Array.isArray(ast) && ast.length > 1) throw new SqlParseError(SEVERAL_STATEMENTS, raw.start);
  for (const root of Array.isArray(ast) ? ast : [ast]) collectOps(root as AstNode, raw.start, stmt.ops);
  if (words.slice(0, 3).includes('TEMPORARY')) for (const op of stmt.ops) if (op.op === 'create_table' || op.op === 'drop_table') op.temporary = true;
  collectFacts(ast, raw, stmt.facts);
  if (words[0] !== 'CALL') collectCalls(ast, stmt);
  if (raw.tokens.some((t, i) => /^(OUTFILE|DUMPFILE)$/.test(t.text) && t.type === 'word' && raw.tokens[i - 1]?.text === 'INTO')) {
    stmt.unchecked.push({ offset: raw.start, what: 'The file on the server that SELECT writes' });
  }
  const writes = /^(INSERT|REPLACE|UPDATE|DELETE|LOAD|WITH)$/.test(words[0] ?? '');
  if (writes && raw.tokens.some((t, i) => raw.tokens[i + 1]?.text === '.' && raw.tokens[i - 1]?.text !== '.' && t.type !== 'string' && SYSTEM_SCHEMAS.test(plain(t)))) {
    stmt.unchecked.push({ offset: raw.start, what: 'A statement that can change a system table' });
  }
  const opening = raw.tokens[0]?.text === '(' ? '(' : words.join(' ').trim();
  const created = /^CREATE (?:OR REPLACE )?(?:DATABASE|SCHEMA|VIEW|ALGORITHM|DEFINER|SQL|USER|ROLE|FUNCTION|PROCEDURE)/;
  if (stmt.ops.length === 0 && !HARMLESS.test(`${opening} `) && !created.test(opening)) {
    const what = words.slice(0, /^(CALL|EXECUTE|PREPARE|TRUNCATE)$/.test(words[0]!) ? 1 : 2).join(' ').trim();
    stmt.unchecked.push({ offset: raw.start, what });
  }
  return stmt;
}

/** information_schema is read-only. */
const SYSTEM_SCHEMAS = /^(mysql|sys|performance_schema)$/i;

const SEVERAL_STATEMENTS =
  'More than one statement stands between two delimiters. Only one can be analyzed, and the body of a stored program cannot. Review it by hand.';

/** With a custom DELIMITER the server gets everything between two of them, and runs all of it. */
function assertSingleStatement({ tokens }: RawStatement): void {
  const at = tokens.findIndex((t, i) => t.type === 'op' && t.text === ';' && i < tokens.length - 1);
  if (at >= 0) throw new SqlParseError(SEVERAL_STATEMENTS, tokens[0]!.start);
}

const QUOTING =
  'This statement can change how quotes, backslashes and operators are read, so the statements after it may be split in the wrong place or mean something else. Use a constant sql_mode without NO_BACKSLASH_ESCAPES, ANSI, PIPES_AS_CONCAT and HIGH_NOT_PRECEDENCE, and utf8mb4, or check the rest of the file by hand.';

/** Settings that change neither the meaning of later SQL nor its locks, and those that are handled on their own. */
const HARMLESS_SETTINGS =
  /^(SQL_MODE|FOREIGN_KEY_CHECKS|UNIQUE_CHECKS|CHARACTER_SET_\w+|COLLATION_CONNECTION|TIME_ZONE|AUTOCOMMIT|LOCK_WAIT_TIMEOUT|INNODB_LOCK_WAIT_TIMEOUT|WAIT_TIMEOUT|INTERACTIVE_TIMEOUT|NET_(READ|WRITE)_TIMEOUT|MAX_EXECUTION_TIME|SQL_NOTES|SQL_WARNINGS|SQL_SAFE_UPDATES|SQL_QUOTE_SHOW_CREATE|GROUP_CONCAT_MAX_LEN|TMP_TABLE_SIZE|MAX_HEAP_TABLE_SIZE|SORT_BUFFER_SIZE|TRANSACTION_ISOLATION|TX_ISOLATION|DEFAULT_STORAGE_ENGINE|INNODB_STRICT_MODE|EXPLICIT_DEFAULTS_FOR_TIMESTAMP|CTE_MAX_RECURSION_DEPTH|INNODB_DDL_THREADS|INNODB_DDL_BUFFER_SIZE|INNODB_PARALLEL_READ_THREADS|INFORMATION_SCHEMA_STATS_EXPIRY)$/;

/** Every mode that leaves quotes, backslashes, NOT and || alone. */
const HARMLESS_MODES = new Set(
  (
    'ALLOW_INVALID_DATES ERROR_FOR_DIVISION_BY_ZERO IGNORE_SPACE NO_AUTO_CREATE_USER NO_AUTO_VALUE_ON_ZERO ' +
    'NO_DIR_IN_CREATE NO_ENGINE_SUBSTITUTION NO_UNSIGNED_SUBTRACTION NO_ZERO_DATE NO_ZERO_IN_DATE ONLY_FULL_GROUP_BY ' +
    'PAD_CHAR_TO_FULL_LENGTH REAL_AS_FLOAT STRICT_ALL_TABLES STRICT_TRANS_TABLES TIME_TRUNCATE_FRACTIONAL TRADITIONAL'
  ).split(' '),
);
/** Left out are those in which the second byte of a character can be a backslash: big5, cp932, gb18030, gbk and sjis. */
const HARMLESS_CHARSETS = /^(utf8(mb[34])?|latin[1257]|ascii|binary|euckr|eucjpms|ujis|gb2312|greek|hebrew|koi8[ru]|cp125[0167]|cp85[02]|cp866|default)$/i;
const charsetOf = (t: Token | undefined): string => (t === undefined ? '' : t.type === 'string' ? unquoted(t) : plain(t));

const plain = (t: Token | undefined): string =>
  t === undefined ? '' : t.type === 'quoted' || t.type === 'string' ? t.raw.slice(1, -1).toUpperCase() : t.text.toUpperCase();
const unquoted = (t: Token): string => t.raw.slice(1, -1);

/** Reads assignments to sql_mode, character sets and user variables. An unknown value counts as harmful. */
function collectQuoting(raw: RawStatement, stmt: Statement): void {
  const { tokens } = raw;
  const report = (): void => {
    stmt.unanalyzed.push({ offset: raw.start, reason: QUOTING });
  };
  const variables = new Set<string>();
  tokens.forEach((t, i) => {
    // @name, but not @@name. "@" stands between user and host in GRANT too, which does no harm here.
    if (t.text === '@' && tokens[i + 1]?.text !== '@' && tokens[i - 1]?.text !== '@' && tokens[i + 1]) variables.add(plain(tokens[i + 1]));
  });
  const saved = new Set<string>();
  const assigned = new Set<string>();
  const restored = new Set<string>();
  if (plain(tokens[0]) === 'SET') {
    if (plain(tokens[1]) === 'NAMES' || /^(CHARSET|CHARACTER)$/.test(plain(tokens[1]))) {
      const value = tokens[plain(tokens[1]) === 'CHARACTER' ? 3 : 2];
      if (!HARMLESS_CHARSETS.test(charsetOf(value))) report();
    }
    for (const part of splitTopLevel(tokens.slice(1))) {
      const at = part.findIndex((t) => t.text === '=');
      if (at < 0) continue;
      const target = part.slice(0, at).filter((t) => t.text !== ':');
      const value = part.slice(at + 1);
      const name = plain(target.at(-1));
      const isUserVariable = target.length === 2 && target[0]!.text === '@';
      if (target.some((t, i) => i < target.length - 1 && /^(GLOBAL|PERSIST|PERSIST_ONLY)$/.test(plain(t)))) {
        stmt.unchecked.push({ offset: raw.start, what: 'A setting for the whole server' });
      } else if (!isUserVariable && !HARMLESS_SETTINGS.test(name)) stmt.unchecked.push({ offset: raw.start, what: 'This setting' });
      if (target.length === 2 && target[0]!.text === '@') {
        // SET @OLD_SQL_MODE = @@SQL_MODE
        assigned.add(name);
        if (isCurrent(value)) saved.add(name);
      } else if (name === 'SQL_MODE' || name === 'CHARACTER_SET_CLIENT') {
        // mysqldump restores a value that it saved in a variable.
        if (value.length === 2 && value[0]!.text === '@') {
          restored.add(plain(value[1]));
          stmt.session.push({ effect: 'restore_sql_mode', name: plain(value[1]), offset: raw.start, reason: QUOTING });
        } else if (name === 'SQL_MODE' ? !isHarmlessMode(value) : value.length !== 1 || !HARMLESS_CHARSETS.test(charsetOf(value[0]))) report();
      }
    }
  }
  for (const name of variables) if (assigned.has(name) || !restored.has(name)) stmt.session.push({ effect: 'variable', name, saves: saved.has(name) });
}

/** @@sql_mode, @@session.sql_mode, @@character_set_client */
function isCurrent(value: Token[]): boolean {
  const words = value.map(plain);
  return words[0] === '@' && words[1] === '@' && /^(SQL_MODE|CHARACTER_SET_CLIENT)$/.test(words.at(-1)!) && (words.length === 3 || (words.length === 5 && /^(SESSION|LOCAL|GLOBAL)$/.test(words[2]!)));
}

/** A constant list of harmless modes, or CONCAT / REPLACE of such lists and the current mode. */
function isHarmlessMode(value: Token[]): boolean {
  return value.every((t, i) => {
    if (t.type === 'string') return unquoted(t).split(',').every((m) => m.trim() === '' || HARMLESS_MODES.has(m.trim().toUpperCase()));
    if (t.type === 'number') return value.length === 1 && Number(t.raw) === 0;
    if (/^[(),.]$/.test(t.text)) return true;
    if (t.text === '@') return value[i + 1]?.text === '@' || value[i - 1]?.text === '@';
    const word = plain(t);
    if (word === 'DEFAULT') return value.length === 1;
    if (/^(CONCAT|REPLACE)$/.test(word)) return value[i + 1]?.text === '(';
    return /^(SESSION|LOCAL|GLOBAL|SQL_MODE)$/.test(word) || (value.length === 1 && HARMLESS_MODES.has(word));
  });
}

/** SET foreign_key_checks = 0, in any of its spellings. */
function foreignKeyChecks(raw: RawStatement): boolean | undefined {
  const words = raw.tokens.filter((t) => t.type !== 'op').map((t) => t.text);
  if (words[0] !== 'SET') return undefined;
  const at = words.indexOf('FOREIGN_KEY_CHECKS');
  if (at < 0 || words[at - 1] === 'GLOBAL' || words[at - 1] === 'PERSIST') return undefined;
  return !/^(0|OFF|FALSE)$/.test(words[at + 1] ?? '');
}

/** Valid statements that the library rejects and that no rule is about. */
function isHarmlessStatement(raw: RawStatement): boolean {
  const c = new Cursor(raw.tokens, raw.end);
  try {
    if (c.eat('SET', 'NAMES')) {
      c.next();
      if (c.eat('COLLATE')) c.next();
      return c.done;
    }
    // The library rejects ON and OFF as values.
    if (c.eat('SET')) {
      do {
        if (!(c.eat('SESSION') || c.eat('LOCAL') || c.eat('GLOBAL'))) c.eat('PERSIST');
        c.ident();
        c.eat(':');
        c.expect('=');
        const value = c.next();
        if (value.type === 'op' || value.type === 'quoted') return false;
      } while (c.eat(','));
      return c.done;
    }
    if (c.eat('ANALYZE')) {
      if (!c.eat('LOCAL')) c.eat('NO_WRITE_TO_BINLOG');
      c.expect('TABLE');
      do c.name();
      while (c.eat(','));
      return c.done;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * The library backtracks, and some nestings take it exponential time. It reads
 * its input only through these methods, so counting the calls gives a limit
 * that, unlike a timer, always stops at the same point.
 */
class MeteredInput {
  readonly length: number;
  private left: number;

  constructor(private readonly text: string) {
    this.length = text.length;
    // Ordinary statements need 30 to 150 steps per character.
    this.left = 3_000_000 + text.length * 400;
  }

  charCodeAt(i: number): number {
    this.step();
    return this.text.charCodeAt(i);
  }

  charAt(i: number): string {
    this.step();
    return this.text.charAt(i);
  }

  substr(from: number, length?: number): string {
    this.step();
    return this.text.substr(from, length);
  }

  substring(from: number, to?: number): string {
    this.step();
    return this.text.substring(from, to);
  }

  slice(from: number, to?: number): string {
    this.step();
    return this.text.slice(from, to);
  }

  trim(): this {
    return this;
  }

  private step(): void {
    if (--this.left < 0) throw new SqlParseError('This statement is nested in a way that takes too long to analyze.');
  }
}

function parseWithLibrary(raw: RawStatement, sql: string): unknown {
  const text = blankUnsupportedClauses(raw, blankNonTokens(raw, sql));
  try {
    return parser.astify(new MeteredInput(text) as unknown as string, { database: 'mysql', parseOptions: { includeLocations: true } });
  } catch (e) {
    if (e instanceof SqlParseError) throw e;
    const at = (e as { location?: { start?: { offset?: number } } }).location?.start?.offset;
    throw new SqlParseError(
      'The MySQL parser rejected this statement. It is malformed or uses syntax this linter does not support.',
      typeof at === 'number' ? Math.min(raw.start + at, raw.end) : undefined,
    );
  }
}

/** Blanks valid clauses that the library does not know and that no rule reads. Keeps offsets. */
function blankUnsupportedClauses(raw: RawStatement, text: string): string {
  const ranges: [number, number][] = [];
  const { tokens } = raw;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type !== 'word') continue;
    // Index hints: USE | FORCE | IGNORE INDEX (a, b)
    if (/^(USE|FORCE|IGNORE)$/.test(t.text) && /^(INDEX|KEY)$/.test(tokens[i + 1]?.text ?? '')) {
      let j = i + 2;
      // FOR JOIN, FOR ORDER BY or FOR GROUP BY
      if (tokens[j]?.text === 'FOR') j += tokens[j + 1]?.text === 'JOIN' ? 2 : 3;
      if (tokens[j]?.text !== '(') continue;
      do j++;
      while (tokens[j] && !/^[();]$/.test(tokens[j]!.text));
      if (tokens[j]?.text !== ')') continue;
      const close = tokens[j];
      if (close) ranges.push([t.start, close.end]);
    }
    // INSERT ... VALUES (...) AS new ON DUPLICATE KEY UPDATE
    if (t.text === 'AS' && tokens[0]?.text === 'INSERT' && isDuplicateKeyAt(tokens, i + 2)) {
      ranges.push([t.start, tokens[i + 1]!.end]);
    }
  }
  // The library lacks the null-safe comparison. For the rules it behaves like "=".
  const operators = new Set(tokens.filter((t) => t.text === '<').map((t) => t.start - raw.start));
  const patched = text.replace(/<=>/g, (m, at: number) => (operators.has(at) ? '=  ' : m));
  let out = '';
  let done = 0;
  for (const [from, to] of ranges) {
    const a = from - raw.start;
    const b = to - raw.start;
    out += patched.slice(done, a) + patched.slice(a, b).replace(/[^\r\n]/g, ' ');
    done = b;
  }
  return out + patched.slice(done);
}

function isDuplicateKeyAt(tokens: Token[], i: number): boolean {
  return tokens[i]?.text === 'ON' && tokens[i + 1]?.text === 'DUPLICATE';
}

function tableName(node: unknown): string {
  if (!isNode(node)) return '';
  const table = typeof node.table === 'string' ? namePart(node.table) : '';
  return typeof node.db === 'string' && node.db ? `${namePart(node.db)}.${table}` : table;
}

function collectOps(ast: AstNode, offset: number, ops: DdlOp[]): void {
  if (ast.type === 'create' && ast.keyword === 'table') {
    const table = tableName(Array.isArray(ast.table) ? ast.table[0] : ast.table);
    ops.push({ op: 'create_table', table, ifNotExists: Boolean(ast.if_not_exists), offset });
  } else if (ast.type === 'drop' && ast.keyword === 'table' && Array.isArray(ast.name)) {
    ops.push({ op: 'drop_table', tables: ast.name.map(tableName), offset });
  } else if (ast.type === 'rename' && Array.isArray(ast.table)) {
    for (const pair of ast.table) {
      if (Array.isArray(pair)) ops.push({ op: 'rename_table', from: tableName(pair[0]), to: tableName(pair[1]), offset });
    }
  }
}

function startOf(node: unknown): number | undefined {
  let min: number | undefined;
  walk(node, (n) => {
    const at = isNode(n.loc) && isNode(n.loc.start) ? n.loc.start.offset : undefined;
    if (typeof at === 'number' && (min === undefined || at < min)) min = at;
    return !isNode(n.ast);
  });
  return min;
}

function isSelectNode(n: AstNode): boolean {
  return n.type === 'select' && 'columns' in n;
}

function collectFacts(ast: unknown, raw: RawStatement, facts: QueryFact[]): void {
  /** Library locations can start on the whitespace before a clause. */
  const abs = (local: number | undefined): number => {
    const at = raw.start + (local ?? 0);
    let low = 0;
    let high = raw.tokens.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (raw.tokens[mid]!.end > at) high = mid;
      else low = mid + 1;
    }
    return raw.tokens[low]?.start ?? raw.start;
  };
  const existsBodies = new Set<unknown>();

  walk(ast, (n) => {
    if (n.type === 'unary_expr' || n.type === 'function') {
      const name = functionName(n) || String(n.operator ?? '');
      if (/EXISTS$/i.test(name)) {
        walk(n.type === 'function' ? n.args : n.expr, (x) => {
          if (isSelectNode(x)) existsBodies.add(x);
          return !isSelectNode(x);
        });
      }
    }
    if (n.type === 'update' || n.type === 'delete') {
      const verb = n.type === 'update' ? 'UPDATE' : 'DELETE';
      const targets = verb === 'DELETE' && Array.isArray(n.from) ? n.from : n.table;
      const at = raw.tokens.find((t) => t.type === 'word' && t.text === verb)?.start ?? raw.start;
      facts.push({
        fact: 'dml',
        verb,
        table: tableName(Array.isArray(targets) ? targets[0] : targets),
        where: whereState(n.where),
        ...allWhereSet(n.where, tableName(Array.isArray(targets) ? targets[0] : targets)),
        offset: at,
      });
      collectPredicates(n.where, abs, facts);
    }
    if (isSelectNode(n)) {
      collectPredicates(n.where, abs, facts);
      const limit = n.limit;
      if (isNode(limit) && Array.isArray(limit.value) && limit.value.length > 0) {
        const values = limit.value.map((v) => (isNode(v) && typeof v.value === 'number' ? v.value : undefined));
        const reversed = limit.seperator === ',';
        const count = reversed ? values[1] : values[0];
        const rowOffset = reversed ? values[0] : values[1];
        facts.push({
          fact: 'limit',
          ordered: Boolean(n.orderby) || Boolean(n._orderby),
          orderIrrelevant: !n.from || existsBodies.has(n) || (!n.groupby && isAggregateOnly(n.columns)),
          hasEqualityFilter: hasEquality(n.where),
          offset: abs(startOf(limit)),
          ...(count !== undefined ? { limit: count } : {}),
          ...(rowOffset !== undefined ? { rowOffset } : {}),
        });
      }
    }
  });
}

/** A stored function can change any table. */
function collectCalls(ast: unknown, stmt: Statement): void {
  const seen = new Set<string>();
  walk(ast, (n) => {
    if (n.type !== 'function') return;
    const name = functionName(n);
    if (name === '' || seen.has(name) || MYSQL_FUNCTIONS.has(name.toLowerCase())) return;
    seen.add(name);
    stmt.unchecked.push({ offset: stmt.offset, what: `The function ${displayName(name)}` });
  });
}

function functionName(n: AstNode): string {
  if (typeof n.name === 'string') return n.name;
  const parts = isNode(n.name) ? n.name.name : undefined;
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => (isNode(p) ? String(p.value) : '')).join('.');
}

function isAggregateOnly(columns: unknown): boolean {
  if (!Array.isArray(columns) || columns.length === 0) return false;
  return columns.every((c) => {
    const e = isNode(c) ? c.expr : undefined;
    return isNode(e) && !e.over && (e.type === 'aggr_func' || AGGREGATES.has(functionName(e).toUpperCase()));
  });
}

function hasEquality(where: unknown): boolean {
  let found = false;
  walk(where, (n) => {
    if (n.type !== 'binary_expr') return false;
    if (n.operator === '=' && isNode(n.left) && n.left.type === 'column_ref') found = true;
    return n.operator === 'AND';
  });
  return found;
}

function whereState(where: unknown): 'missing' | 'constant' | 'present' {
  if (!where) return 'missing';
  if (isAlwaysTrue(where)) return 'constant';
  let dynamic = false;
  walk(where, (n) => {
    // Parameters, columns, functions and subqueries can all make the filter selective.
    if (['column_ref', 'function', 'param', 'origin', 'var', 'select'].includes(String(n.type)) || isNode(n.ast)) {
      dynamic = true;
    }
    return !dynamic;
  });
  return dynamic ? 'present' : 'constant';
}

/** Conditions such as id = id, or x = 1 OR 1 = 1. Anything else is taken as selective. */
function isAlwaysTrue(node: unknown, depth = 0): boolean {
  if (!isNode(node) || depth > 50) return false;
  if (node.type === 'bool') return node.value === true;
  if (node.type === 'number') return Number(node.value) !== 0;
  if (isEmptyExists(node)) return true;
  if (node.type !== 'binary_expr') return false;
  const { operator, left, right } = node;
  if (operator === 'OR' || operator === '||') return isAlwaysTrue(left, depth + 1) || isAlwaysTrue(right, depth + 1);
  if (operator === 'AND' || operator === '&&') return isAlwaysTrue(left, depth + 1) && isAlwaysTrue(right, depth + 1);
  return /^(=|<=|>=|<=>|LIKE)$/.test(String(operator)) && sameOperand(left, right);
}

/** id IS NOT NULL, id > 0, or id IN (SELECT id FROM the same table) */
function allWhereSet(where: unknown, table: string): { allWhereSet?: string } {
  if (!isNode(where) || where.type !== 'binary_expr' || !isNode(where.left) || where.left.type !== 'column_ref' || !isNode(where.right)) return {};
  const column = columnIn(where.left);
  const { operator, right } = where;
  const list = right.type === 'expr_list' && Array.isArray(right.value) ? right.value : [];
  const inner = isNode(list[0]) ? list[0].ast : undefined;
  const from = isNode(inner) && Array.isArray(inner.from) && inner.from.length === 1 ? inner.from[0] : undefined;
  const holds =
    (operator === 'IS NOT' && right.type === 'null') ||
    ((operator === '>' || operator === '>=') && right.type === 'number' && Number(right.value) <= (operator === '>' ? 0 : 1)) ||
    (operator === 'IN' && isNode(inner) && !inner.where && !inner.limit && isNode(from) && tableName(from) === table);
  return holds && column !== undefined ? { allWhereSet: column } : {};
}

/** EXISTS (SELECT 1), without a table */
function isEmptyExists(node: AstNode): boolean {
  if (node.type !== 'function' || !/^EXISTS$/i.test(functionName(node)) || !isNode(node.args) || !Array.isArray(node.args.value)) return false;
  const inner = isNode(node.args.value[0]) ? node.args.value[0].ast : undefined;
  return isNode(inner) && inner.type === 'select' && !inner.from && !inner.where && !inner.limit && !inner.having;
}

function sameOperand(a: unknown, b: unknown): boolean {
  if (!isNode(a) || !isNode(b) || a.type !== b.type) return false;
  if (a.type === 'column_ref') return columnIn(a) === columnIn(b) && String(a.table ?? '') === String(b.table ?? '');
  return /^(number|single_quote_string|double_quote_string|string|bool)$/.test(String(a.type)) && a.value === b.value;
}

/** First column used in the expression, ignoring subqueries. */
function columnIn(node: unknown): string | undefined {
  let column: string | undefined;
  walk(node, (n) => {
    if (isNode(n.ast) || isSelectNode(n)) return false;
    if (n.type === 'column_ref' && column === undefined) {
      const c = n.column;
      column = typeof c === 'string' ? c : isNode(c) && isNode(c.expr) ? String(c.expr.value) : 'column';
    }
    return column === undefined;
  });
  return column;
}

/** Name of the function applied to a column, or undefined for a bare column or a constant. */
function wrapper(node: unknown): { fn: string; column: string } | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === 'function') {
    const column = columnIn(node.args);
    return column ? { fn: functionName(node).toUpperCase(), column } : undefined;
  }
  if (node.type === 'extract') {
    const column = columnIn(node.args);
    return column ? { fn: 'EXTRACT', column } : undefined;
  }
  if (node.type === 'cast') {
    const target = Array.isArray(node.target) ? node.target[0] : node.target;
    const column = columnIn(node.expr);
    if (column && isNode(target) && target.dataType === 'DATE') return { fn: 'CAST AS DATE', column };
  }
  return undefined;
}

function startsWithWildcard(node: unknown): boolean {
  if (!isNode(node)) return false;
  if (typeof node.value === 'string' && /string$/.test(String(node.type))) return /^[%_]/.test(node.value);
  if (node.type === 'function' && /^CONCAT$/i.test(functionName(node))) {
    const args = isNode(node.args) && Array.isArray(node.args.value) ? node.args.value : [];
    return startsWithWildcard(args[0]);
  }
  return false;
}

function collectPredicates(where: unknown, abs: (n: number | undefined) => number, facts: QueryFact[]): void {
  walk(where, (n) => {
    // Subqueries are visited on their own.
    if (isNode(n.ast) || isSelectNode(n)) return false;
    if (n.type !== 'binary_expr') return;
    const operator = String(n.operator).toUpperCase();
    if (!COMPARISONS.has(operator)) return;
    const sides: [unknown, unknown][] = [[n.left, n.right]];
    if (/^(<=>|[<>=]+)$/.test(operator)) sides.push([n.right, n.left]);
    for (const [side, opposite] of sides) {
      const w = wrapper(side);
      if (w && !columnIn(opposite)) {
        facts.push({ fact: 'function_on_column', ...w, operator, offset: abs(startOf(side) ?? startOf(n)) });
        break;
      }
    }
    if (operator === 'LIKE' && startsWithWildcard(n.right)) {
      const column = columnIn(n.left);
      if (column) facts.push({ fact: 'leading_wildcard', column, operator, offset: abs(startOf(n)) });
    }
  });
}
