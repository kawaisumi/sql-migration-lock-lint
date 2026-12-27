import nodeSqlParser from 'node-sql-parser/build/mysql.js';
import { namePart } from '../sql-text.js';
import type { DdlOp, QueryFact, Statement } from '../types.js';
import { Cursor } from './cursor.js';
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
  /^(?:ALTER (?:DATABASE|SCHEMA|VIEW|ALGORITHM|DEFINER|SQL|USER|EVENT|FUNCTION|PROCEDURE)|ANALYZE|BEGIN|COMMIT|DEALLOCATE|DELETE|DESC|DESCRIBE|DO|DROP (?:VIEW|USER|ROLE|EVENT|FUNCTION|PROCEDURE|TRIGGER|TEMPORARY)|EXPLAIN|GRANT|INSERT|LOAD|RENAME|REPLACE|REVOKE|ROLLBACK|SAVEPOINT|SELECT|SET|SHOW|START|TABLE|UNLOCK|UPDATE|USE|VALUES|WITH|\()(?: |$)/;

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
  };
  assertSingleStatement(raw);
  const words = raw.tokens.slice(0, 4).map((t) => (t.type === 'word' ? t.text : ''));

  if (words[0] === 'ALTER' && words[1] === 'TABLE') return Object.assign(stmt, parseAlterTable(raw.tokens, raw.end));
  if (words[0] === 'CREATE' && (words[1] === 'INDEX' || words[2] === 'INDEX') && /^(INDEX|UNIQUE|FULLTEXT|SPATIAL)$/.test(words[1]!)) {
    return Object.assign(stmt, parseIndexStatement(raw.tokens, raw.end));
  }
  if (words[0] === 'DROP' && words[1] === 'INDEX') return Object.assign(stmt, parseIndexStatement(raw.tokens, raw.end));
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
    stmt.session.push({ effect: 'schema', name: new Cursor(raw.tokens.slice(1), raw.end).ident(), local: false });
    return stmt;
  }
  const fkChecks = foreignKeyChecks(raw);
  if (fkChecks !== undefined) stmt.session.push({ effect: 'foreign_key_checks', enabled: fkChecks });
  if (changesQuoting(raw)) {
    stmt.unanalyzed.push({
      offset: raw.start,
      reason: 'This sql_mode changes how quotes and backslashes are read, so the statements after it may be split in the wrong place. Check the rest of the file by hand.',
    });
  }
  if (isHarmlessStatement(raw)) return stmt;
  // The library reads "foo = 1" as an assignment, so a typo in the verb could pass.
  if (!STATEMENT_VERBS.has(words[0] ?? '') && raw.tokens[0]?.text !== '(') {
    throw new SqlParseError('Unknown statement. It is malformed or uses syntax this linter does not support.', raw.start);
  }

  const ast = parseWithLibrary(raw, sql);
  if (Array.isArray(ast) && ast.length > 1) throw new SqlParseError(SEVERAL_STATEMENTS, raw.start);
  for (const root of Array.isArray(ast) ? ast : [ast]) collectOps(root as AstNode, raw.start, stmt.ops);
  if (words.slice(0, 3).includes('TEMPORARY')) for (const op of stmt.ops) if (op.op === 'create_table') op.temporary = true;
  collectFacts(ast, raw, stmt.facts);
  const opening = raw.tokens[0]?.text === '(' ? '(' : words.join(' ').trim();
  const created = /^CREATE (?:OR REPLACE )?(?:DATABASE|SCHEMA|VIEW|ALGORITHM|DEFINER|SQL|USER|ROLE|EVENT|FUNCTION|AGGREGATE|PROCEDURE|TRIGGER)/;
  if (stmt.ops.length === 0 && !HARMLESS.test(`${opening} `) && !created.test(opening)) {
    const what = words.slice(0, /^(CALL|EXECUTE|PREPARE|TRUNCATE)$/.test(words[0]!) ? 1 : 2).join(' ').trim();
    stmt.unchecked.push({ offset: raw.start, what });
  }
  return stmt;
}

const SEVERAL_STATEMENTS =
  'More than one statement stands between two delimiters. Only one can be analyzed, and the body of a stored program cannot. Review it by hand.';

/** With a custom DELIMITER the server gets everything between two of them, and runs all of it. */
function assertSingleStatement({ tokens }: RawStatement): void {
  const at = tokens.findIndex((t, i) => t.type === 'op' && t.text === ';' && i < tokens.length - 1);
  if (at >= 0) throw new SqlParseError(SEVERAL_STATEMENTS, tokens[0]!.start);
}

/** SET sql_mode with a mode that changes where a string literal ends. */
function changesQuoting(raw: RawStatement): boolean {
  if (raw.tokens[0]?.text !== 'SET') return false;
  const at = raw.tokens.findIndex((t) => t.text === 'SQL_MODE' || /^`sql_mode`$/i.test(t.raw));
  if (at < 0) return false;
  return raw.tokens.slice(at).some((t) => (t.type === 'string' ? /NO_BACKSLASH_ESCAPES|ANSI/i.test(t.raw) : t.type === 'number' && Number(t.raw) > 0));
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

/** The library needs exponential time for these when they are nested. */
const EXPONENTIAL = /^(CAST|TRIM|CONVERT)$/;
const MAX_EXPONENTIAL_NESTING = 5;

function assertAffordable(raw: RawStatement): void {
  const open: boolean[] = [];
  let depth = 0;
  raw.tokens.forEach((t, i) => {
    if (t.type !== 'op') return;
    if (t.text === '(') {
      const slow = EXPONENTIAL.test(raw.tokens[i - 1]?.text ?? '');
      open.push(slow);
      if (slow && ++depth > MAX_EXPONENTIAL_NESTING) {
        throw new SqlParseError(`CAST and TRIM are nested deeper than ${MAX_EXPONENTIAL_NESTING} levels.`, t.start);
      }
    } else if (t.text === ')' && open.pop()) depth--;
  });
}

function parseWithLibrary(raw: RawStatement, sql: string): unknown {
  assertAffordable(raw);
  const text = blankUnsupportedClauses(raw, blankNonTokens(raw, sql));
  try {
    return parser.astify(text, { database: 'mysql', parseOptions: { includeLocations: true } });
  } catch (e) {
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
  if (node.type !== 'binary_expr') return false;
  const { operator, left, right } = node;
  if (operator === 'OR' || operator === '||') return isAlwaysTrue(left, depth + 1) || isAlwaysTrue(right, depth + 1);
  if (operator === 'AND' || operator === '&&') return isAlwaysTrue(left, depth + 1) && isAlwaysTrue(right, depth + 1);
  return /^(=|<=|>=|<=>|LIKE)$/.test(String(operator)) && sameOperand(left, right);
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
