import { loadModule, parsePlPgSQLSync, parseSync } from 'libpg-query';
import type { ColumnType, PgLock, Statement } from '../types.js';
import { SqlParseError } from './error.js';
import { splitTopLevel } from './cursor.js';
import { blankNonTokens, lex, maskedText, type RawStatement } from './lexer.js';
import { isNode, walk, type AstNode } from './walk.js';

export async function initPostgres(): Promise<void> {
  await loadModule();
}

/** Stands in for ?, %s and :name, which are valid in drivers but not in SQL. */
const PLACEHOLDER = '9';

export function parsePostgres(raw: RawStatement, sql: string): Statement {
  const text = blankNonTokens(raw, sql);
  const stmt = adapt(text, raw.start, 0);
  stmt.end = raw.end;
  stmt.maskedText = maskedText(raw);
  return stmt;
}

function adapt(text: string, base: number, depth: number): Statement {
  const stmt: Statement = {
    dialect: 'postgres',
    offset: base,
    end: base + text.length,
    ops: [],
    facts: [],
    session: [],
    locks: [],
    maskedText: '',
    unanalyzed: [],
  };
  const { ast, toIndex } = parseText(text, base);
  const ctx: Ctx = { stmt, text, base, toIndex };

  const root = isNode(ast) ? ast : {};
  collectDdl(root, ctx);
  collectFacts(root, ctx);
  if (isNode(root.DoStmt)) analyzeDoBlock(text, root.DoStmt, ctx, depth);
  return stmt;
}

interface Ctx {
  stmt: Statement;
  text: string;
  base: number;
  /** libpg-query reports UTF-8 byte offsets. JavaScript strings are UTF-16. */
  toIndex: (byte: number) => number;
}

function at(ctx: Ctx, location: unknown): number {
  return typeof location === 'number' ? ctx.base + ctx.toIndex(location) : ctx.base;
}

function byteToIndex(text: string): (byte: number) => number {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(text)) return (b) => b;
  const map = new Map<number, number>();
  let byte = 0;
  for (let i = 0; i < text.length; ) {
    map.set(byte, i);
    const cp = text.codePointAt(i)!;
    byte += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  return (b) => map.get(b) ?? 0;
}

function parseText(text: string, base: number): { ast: unknown; toIndex: (byte: number) => number } {
  let failure: unknown;
  for (const candidate of [text, withPlaceholders(text)]) {
    if (candidate === undefined) continue;
    try {
      const result = parseSync(candidate) as { stmts?: { stmt?: unknown }[] };
      const stmts = result.stmts ?? [];
      if (stmts.length !== 1) break;
      return { ast: stmts[0]!.stmt, toIndex: byteToIndex(candidate) };
    } catch (e) {
      failure ??= e;
    }
  }
  const cursor = (failure as { sqlDetails?: { cursorPosition?: number } } | undefined)?.sqlDetails?.cursorPosition;
  throw new SqlParseError(
    'The PostgreSQL parser rejected this statement. It is malformed or uses syntax this linter does not support.',
    // cursorPosition counts characters (code points), and only seeds a line number.
    typeof cursor === 'number' && cursor > 0 ? base + Math.min(cursor, Math.max(0, text.length - 1)) : undefined,
  );
}

/** Same-length replacement of driver placeholders outside of quotes. */
function withPlaceholders(text: string): string | undefined {
  const replaced = text.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|::|(\?|%s|(?<![:\w]):[A-Za-z_]\w*)/g,
    (m, placeholder: string | undefined) => (placeholder ? PLACEHOLDER.padEnd(m.length) : m),
  );
  return replaced === text ? undefined : replaced;
}

// ---------------------------------------------------------------- DDL

function relName(rel: unknown): string {
  if (!isNode(rel)) return '';
  const name = String(rel.relname ?? '');
  const schema = rel.schemaname;
  return typeof schema === 'string' && schema !== 'public' ? `${schema}.${name}` : name;
}

function str(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  const s = isNode(node.String) ? node.String.sval : undefined;
  return typeof s === 'string' ? s : undefined;
}

function strings(list: unknown): string[] {
  return Array.isArray(list) ? list.map(str).filter((s): s is string => s !== undefined) : [];
}

function qualified(list: unknown): string {
  const parts = strings(list);
  return (parts[0] === 'public' && parts.length > 1 ? parts.slice(1) : parts).join('.');
}

function typeOf(node: unknown): ColumnType | undefined {
  if (!isNode(node)) return undefined;
  const base = strings(node.names).filter((n) => n !== 'pg_catalog').join('.');
  const args: string[] = [];
  if (Array.isArray(node.typmods)) {
    for (const t of node.typmods) {
      const c = isNode(t) && isNode(t.A_Const) ? t.A_Const : undefined;
      const v = c && isNode(c.ival) ? (c.ival.ival ?? 0) : undefined;
      args.push(v === undefined ? '?' : String(v));
    }
  }
  return { base: Array.isArray(node.arrayBounds) ? `${base}[]` : base, args };
}

/** ALTER TABLE subcommands that take less than ACCESS EXCLUSIVE. Checked by verify/postgres.mjs. */
const WEAKER_LOCKS: Record<string, PgLock> = {
  AT_ValidateConstraint: 'SHARE UPDATE EXCLUSIVE',
  AT_SetStatistics: 'SHARE UPDATE EXCLUSIVE',
  AT_SetOptions: 'SHARE UPDATE EXCLUSIVE',
  AT_ResetOptions: 'SHARE UPDATE EXCLUSIVE',
  AT_SetRelOptions: 'SHARE UPDATE EXCLUSIVE',
  AT_ResetRelOptions: 'SHARE UPDATE EXCLUSIVE',
  AT_ClusterOn: 'SHARE UPDATE EXCLUSIVE',
  AT_DropCluster: 'SHARE UPDATE EXCLUSIVE',
  AT_AttachPartition: 'SHARE UPDATE EXCLUSIVE',
  AT_EnableTrig: 'SHARE ROW EXCLUSIVE',
  AT_EnableAlwaysTrig: 'SHARE ROW EXCLUSIVE',
  AT_EnableReplicaTrig: 'SHARE ROW EXCLUSIVE',
  AT_EnableTrigAll: 'SHARE ROW EXCLUSIVE',
  AT_EnableTrigUser: 'SHARE ROW EXCLUSIVE',
  AT_DisableTrig: 'SHARE ROW EXCLUSIVE',
  AT_DisableTrigAll: 'SHARE ROW EXCLUSIVE',
  AT_DisableTrigUser: 'SHARE ROW EXCLUSIVE',
};

function collectDdl(root: AstNode, ctx: Ctx): void {
  const { ops, locks, session } = ctx.stmt;
  const offset = ctx.base;

  const alter = root.AlterTableStmt;
  if (isNode(alter)) {
    const table = relName(alter.relation);
    // ALTER INDEX / SEQUENCE / VIEW share this node, and only tables have rules.
    if (alter.objtype !== 'OBJECT_TABLE') return;
    const cmds = Array.isArray(alter.cmds) ? alter.cmds : [];
    const offsets = clauseOffsets(ctx, cmds.length);
    cmds.forEach((wrapped, i) => {
      const cmd = isNode(wrapped) && isNode(wrapped.AlterTableCmd) ? wrapped.AlterTableCmd : undefined;
      if (cmd) collectAlterCommand(cmd, table, ctx, offsets[i] ?? ctx.base);
    });
    return;
  }

  const create = root.CreateStmt;
  if (isNode(create)) {
    const columns = new Map<string, ColumnType>();
    for (const e of Array.isArray(create.tableElts) ? create.tableElts : []) {
      const def = isNode(e) && isNode(e.ColumnDef) ? e.ColumnDef : undefined;
      const type = typeOf(def?.typeName);
      if (def && type) columns.set(String(def.colname).toLowerCase(), type);
    }
    ops.push({
      op: 'create_table',
      table: relName(create.relation),
      ifNotExists: Boolean(create.if_not_exists),
      columns,
      offset,
    });
    return;
  }

  const createAs = root.CreateTableAsStmt;
  if (isNode(createAs) && isNode(createAs.into)) {
    const table = relName(createAs.into.rel);
    ops.push({ op: 'create_table', table, ifNotExists: Boolean(createAs.if_not_exists), columns: new Map(), offset });
    return;
  }

  const index = root.IndexStmt;
  if (isNode(index)) {
    const expressions: string[] = [];
    for (const p of Array.isArray(index.indexParams) ? index.indexParams : []) {
      const w = isNode(p) && isNode(p.IndexElem) ? wrapper(p.IndexElem.expr) : undefined;
      if (w) expressions.push(`${w.fn}(${w.column})`);
    }
    ops.push({
      op: 'create_index',
      table: relName(index.relation),
      concurrently: Boolean(index.concurrent),
      expressions,
      offset,
      ...(typeof index.idxname === 'string' ? { name: index.idxname } : {}),
    });
    return;
  }

  const drop = root.DropStmt;
  if (isNode(drop)) {
    const names = (Array.isArray(drop.objects) ? drop.objects : []).map((o) =>
      isNode(o) && isNode(o.List) ? qualified(o.List.items) : (str(o) ?? ''),
    );
    if (drop.removeType === 'OBJECT_INDEX') {
      ops.push({ op: 'drop_index', names, concurrently: Boolean(drop.concurrent), offset });
    } else if (drop.removeType === 'OBJECT_TABLE') {
      ops.push({ op: 'drop_table', tables: names, offset });
      for (const table of names) locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'DROP TABLE' });
    }
    return;
  }

  const rename = root.RenameStmt;
  if (isNode(rename) && isNode(rename.relation)) {
    const table = relName(rename.relation);
    const to = String(rename.newname ?? '');
    if (rename.renameType === 'OBJECT_TABLE') {
      const schema = table.includes('.') ? `${table.slice(0, table.indexOf('.'))}.` : '';
      ops.push({ op: 'rename_table', from: table, to: schema + to, offset });
      locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'RENAME' });
    } else if (rename.renameType === 'OBJECT_COLUMN' && rename.relationType === 'OBJECT_TABLE') {
      ops.push({ op: 'rename_column', table, column: String(rename.subname ?? ''), to, offset });
      locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'RENAME COLUMN' });
    }
    return;
  }

  const truncate = root.TruncateStmt;
  if (isNode(truncate) && Array.isArray(truncate.relations)) {
    for (const r of truncate.relations) {
      const table = isNode(r) ? relName(r.RangeVar) : '';
      locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'TRUNCATE' });
    }
    return;
  }

  const tx = root.TransactionStmt;
  if (isNode(tx)) {
    if (tx.kind === 'TRANS_STMT_BEGIN' || tx.kind === 'TRANS_STMT_START') session.push({ effect: 'begin' });
    else if (/^TRANS_STMT_(COMMIT|ROLLBACK|PREPARE)$/.test(String(tx.kind))) session.push({ effect: 'end' });
    return;
  }

  const set = root.VariableSetStmt;
  if (isNode(set)) {
    const local = Boolean(set.is_local);
    if (set.kind === 'VAR_RESET_ALL') session.push({ effect: 'lock_timeout', enabled: false, local: false });
    else if (set.name === 'lock_timeout') {
      const arg = Array.isArray(set.args) ? set.args[0] : undefined;
      const enabled = set.kind === 'VAR_SET_VALUE' && isPositiveTimeout(constant(arg));
      session.push({ effect: 'lock_timeout', enabled, local });
    }
    return;
  }

  // SELECT set_config('lock_timeout', '5s', false)
  const select = root.SelectStmt;
  if (isNode(select) && Array.isArray(select.targetList)) {
    for (const t of select.targetList) {
      const call = isNode(t) && isNode(t.ResTarget) && isNode(t.ResTarget.val) ? t.ResTarget.val.FuncCall : undefined;
      if (!isNode(call) || strings(call.funcname).at(-1) !== 'set_config' || !Array.isArray(call.args)) continue;
      if (constant(call.args[0]) !== 'lock_timeout') continue;
      const isLocal = isNode(call.args[2]) && isNode(call.args[2].A_Const) ? call.args[2].A_Const.boolval : undefined;
      const local = isNode(isLocal) && isLocal.boolval === true;
      session.push({ effect: 'lock_timeout', enabled: isPositiveTimeout(constant(call.args[1])), local });
    }
  }
}

/** Many subcommands have no location in the AST, so take it from the tokens. */
function clauseOffsets(ctx: Ctx, count: number): number[] {
  const tokens = lex(ctx.text, 'postgres').statements[0]?.tokens ?? [];
  let i = 2;
  if (tokens[i]?.text === 'IF') i += 2;
  if (tokens[i]?.text === 'ONLY') i++;
  i++;
  while (tokens[i]?.text === '.') i += 2;
  if (tokens[i]?.text === '*') i++;
  const parts = splitTopLevel(tokens.slice(i));
  return parts.length === count ? parts.map((p) => ctx.base + (p[0]?.start ?? 0)) : [];
}

function constant(node: unknown): string | undefined {
  const c = isNode(node) && isNode(node.A_Const) ? node.A_Const : undefined;
  if (!c) return undefined;
  if (isNode(c.sval)) return String(c.sval.sval ?? '');
  if (isNode(c.ival)) return String(c.ival.ival ?? 0);
  if (isNode(c.fval)) return String(c.fval.fval);
  return undefined;
}

function isPositiveTimeout(value: string | undefined): boolean {
  return value !== undefined && Number.parseFloat(value) > 0;
}

function collectAlterCommand(cmd: AstNode, table: string, ctx: Ctx, offset: number): void {
  const { ops, locks } = ctx.stmt;
  const subtype = String(cmd.subtype);
  const name = String(cmd.name ?? '');
  const def = isNode(cmd.def) ? cmd.def : {};
  let lock: PgLock = WEAKER_LOCKS[subtype] ?? 'ACCESS EXCLUSIVE';

  if (subtype === 'AT_AddColumn' && isNode(def.ColumnDef)) {
    const type = typeOf(def.ColumnDef.typeName);
    const column = String(def.ColumnDef.colname);
    ops.push({ op: 'add_column', table, column, offset, ...(type ? { type } : {}) });
  } else if (subtype === 'AT_DropColumn') {
    ops.push({ op: 'drop_column', table, column: name, offset });
  } else if (subtype === 'AT_AlterColumnType' && isNode(def.ColumnDef)) {
    ops.push({
      op: 'change_type',
      table,
      column: name,
      type: typeOf(def.ColumnDef.typeName) ?? { base: 'unknown', args: [] },
      hasUsing: def.ColumnDef.raw_default !== undefined,
      offset,
    });
  } else if (subtype === 'AT_SetNotNull') {
    ops.push({ op: 'set_not_null', table, column: name, offset });
  } else if (subtype === 'AT_AddConstraint' && isNode(def.Constraint)) {
    const c = def.Constraint;
    if (c.contype === 'CONSTR_FOREIGN') lock = 'SHARE ROW EXCLUSIVE';
    const provesNotNull = c.contype === 'CONSTR_NOTNULL' ? strings(c.keys)[0] : notNullColumn(c.raw_expr);
    ops.push({
      op: 'add_constraint',
      table,
      notValid: Boolean(c.skip_validation),
      offset,
      ...(typeof c.conname === 'string' ? { name: c.conname } : {}),
      ...(provesNotNull !== undefined ? { provesNotNull } : {}),
    });
  } else if (subtype === 'AT_ValidateConstraint') {
    ops.push({ op: 'validate_constraint', table, name, offset });
  } else if (subtype === 'AT_DropConstraint') {
    ops.push({ op: 'drop_constraint', table, name, offset });
  } else if (subtype === 'AT_DetachPartition' && isNode(def.PartitionCmd) && def.PartitionCmd.concurrent) {
    lock = 'SHARE UPDATE EXCLUSIVE';
  }
  locks.push({ table, lock, what: 'ALTER TABLE' });
}

/** Column proven not null by an expression such as "a IS NOT NULL [AND ...]". */
function notNullColumn(expr: unknown): string | undefined {
  if (!isNode(expr)) return undefined;
  const test = expr.NullTest;
  if (isNode(test) && test.nulltesttype === 'IS_NOT_NULL' && isNode(test.arg) && isNode(test.arg.ColumnRef)) {
    return strings(test.arg.ColumnRef.fields).at(-1);
  }
  return undefined;
}

// ---------------------------------------------------------------- Queries

const AGGREGATES = /^(count|sum|min|max|avg|bool_and|bool_or|every|array_agg|string_agg|jsonb?_agg|jsonb?_object_agg)$/;

function collectFacts(root: AstNode, ctx: Ctx): void {
  const { facts } = ctx.stmt;
  const existsBodies = new Set<unknown>();
  walk(root, (n) => {
    if (isNode(n.SubLink) && n.SubLink.subLinkType === 'EXISTS_SUBLINK' && isNode(n.SubLink.subselect)) {
      existsBodies.add(n.SubLink.subselect.SelectStmt);
    }
    for (const [key, verb] of [['UpdateStmt', 'UPDATE'], ['DeleteStmt', 'DELETE']] as const) {
      const dml = n[key];
      if (!isNode(dml)) continue;
      // The node has no position of its own, so search back from the table name.
      const table = isNode(dml.relation) ? at(ctx, dml.relation.location) - ctx.base : 0;
      const keyword = ctx.text.slice(0, table).toUpperCase().lastIndexOf(verb);
      facts.push({
        fact: 'dml',
        verb,
        table: relName(dml.relation),
        where: whereState(dml.whereClause),
        offset: ctx.base + Math.max(keyword, 0),
      });
      collectPredicates(dml.whereClause, ctx);
    }
    // Set operations nest SelectStmt bodies directly under larg / rarg.
    if ('limitOption' in n || 'targetList' in n) collectSelect(n, ctx, existsBodies.has(n));
  });
}

function collectSelect(n: AstNode, ctx: Ctx, isExistsBody: boolean): void {
  if (!('op' in n)) return;
  collectPredicates(n.whereClause, ctx);
  if (!n.limitCount && !n.limitOffset) return;
  // LIMIT ALL and LIMIT NULL
  if (!n.limitOffset && isNode(n.limitCount) && isNode(n.limitCount.A_Const) && n.limitCount.A_Const.isnull) return;
  const limit = numeric(n.limitCount);
  const rowOffset = numeric(n.limitOffset);
  ctx.stmt.facts.push({
    fact: 'limit',
    ordered: Array.isArray(n.sortClause) && n.sortClause.length > 0,
    orderIrrelevant:
      isExistsBody || (n.op === 'SETOP_NONE' && !n.fromClause) || (!n.groupClause && isAggregateOnly(n.targetList)),
    hasEqualityFilter: hasEquality(n.whereClause),
    offset: at(ctx, minLocation(n.limitCount ?? n.limitOffset)),
    ...(limit !== undefined ? { limit } : {}),
    ...(rowOffset !== undefined ? { rowOffset } : {}),
  });
}

function numeric(node: unknown): number | undefined {
  const v = constant(node);
  return v === undefined ? undefined : Number(v);
}

function minLocation(node: unknown): number | undefined {
  let min: number | undefined;
  walk(node, (n) => {
    if (isNode(n.SelectStmt)) return false;
    if (typeof n.location === 'number' && (min === undefined || n.location < min)) min = n.location;
    return;
  });
  return min;
}

function isAggregateOnly(targets: unknown): boolean {
  if (!Array.isArray(targets) || targets.length === 0) return false;
  return targets.every((t) => {
    const val = isNode(t) && isNode(t.ResTarget) && isNode(t.ResTarget.val) ? t.ResTarget.val : undefined;
    const call = val?.FuncCall;
    return isNode(call) && !call.over && AGGREGATES.test(strings(call.funcname).at(-1) ?? '');
  });
}

function hasEquality(where: unknown): boolean {
  let found = false;
  walk(where, (n) => {
    if (isNode(n.BoolExpr)) return n.BoolExpr.boolop === 'AND_EXPR';
    const e = n.A_Expr;
    if (isNode(e) && e.kind === 'AEXPR_OP' && strings(e.name)[0] === '=') {
      if (isNode(e.lexpr) && e.lexpr.ColumnRef) found = true;
    }
    return !isNode(e) && !isNode(n.SubLink);
  });
  return found;
}

function whereState(where: unknown): 'missing' | 'constant' | 'present' {
  if (!where) return 'missing';
  let dynamic = false;
  walk(where, (n) => {
    for (const key of ['ColumnRef', 'ParamRef', 'FuncCall', 'SubLink', 'CurrentOfExpr', 'SQLValueFunction']) {
      if (key in n) dynamic = true;
    }
    return !dynamic;
  });
  return dynamic ? 'present' : 'constant';
}

function columnIn(node: unknown): string | undefined {
  let column: string | undefined;
  walk(node, (n) => {
    if (isNode(n.SubLink)) return false;
    if (isNode(n.ColumnRef) && column === undefined) column = strings(n.ColumnRef.fields).at(-1) ?? 'column';
    return column === undefined;
  });
  return column;
}

function wrapper(node: unknown): { fn: string; column: string } | undefined {
  if (!isNode(node)) return undefined;
  const { FuncCall: call, CoalesceExpr: coalesce, TypeCast: cast } = node;
  if (isNode(call)) {
    const column = columnIn(call.args);
    return column ? { fn: strings(call.funcname).at(-1) ?? 'function', column } : undefined;
  }
  if (isNode(coalesce)) {
    const column = columnIn(coalesce.args);
    return column ? { fn: 'coalesce', column } : undefined;
  }
  // Other casts can be free (varchar to text), so only ::date is reported.
  if (isNode(cast) && typeOf(cast.typeName)?.base === 'date') {
    const column = columnIn(cast.arg);
    return column ? { fn: 'cast to date', column } : undefined;
  }
  return undefined;
}

function startsWithWildcard(node: unknown): boolean {
  if (!isNode(node)) return false;
  const text = constant(node);
  if (text !== undefined) return /^[%_]/.test(text);
  const e = node.A_Expr;
  if (isNode(e) && strings(e.name)[0] === '||') return startsWithWildcard(e.lexpr);
  const call = node.FuncCall;
  if (isNode(call) && strings(call.funcname).at(-1) === 'concat' && Array.isArray(call.args)) {
    return startsWithWildcard(call.args[0]);
  }
  return isNode(node.TypeCast) ? startsWithWildcard(node.TypeCast.arg) : false;
}

function collectPredicates(where: unknown, ctx: Ctx): void {
  walk(where, (n) => {
    if (isNode(n.SubLink)) return false;
    const e = n.A_Expr;
    if (!isNode(e)) return;
    const kind = String(e.kind);
    const name = strings(e.name)[0] ?? '';
    const isLike = kind === 'AEXPR_LIKE' || kind === 'AEXPR_ILIKE';
    const comparable =
      ((kind === 'AEXPR_OP' || kind === 'AEXPR_OP_ANY') && /^([<>]=?|=)$/.test(name)) ||
      (kind === 'AEXPR_IN' && name === '=') ||
      kind === 'AEXPR_BETWEEN' ||
      (isLike && !name.startsWith('!'));
    if (!comparable) return;
    const operator = isLike ? kind.slice(6) : kind === 'AEXPR_IN' ? 'IN' : name;
    const sides: [unknown, unknown][] = [[e.lexpr, e.rexpr]];
    if (kind === 'AEXPR_OP') sides.push([e.rexpr, e.lexpr]);
    for (const [side, opposite] of sides) {
      const w = wrapper(side);
      if (w && !columnIn(opposite)) {
        ctx.stmt.facts.push({ fact: 'function_on_column', ...w, operator, offset: at(ctx, minLocation(side)) });
        break;
      }
    }
    if (isLike && startsWithWildcard(e.rexpr)) {
      const column = columnIn(e.lexpr);
      if (column) {
        ctx.stmt.facts.push({ fact: 'leading_wildcard', column, operator, offset: at(ctx, minLocation(e.lexpr)) });
      }
    }
  });
}

// ---------------------------------------------------------------- DO blocks

/**
 * DO bodies run as part of the migration (Drizzle and Prisma emit them), so
 * their static SQL is linted like any other statement.
 */
function analyzeDoBlock(text: string, node: AstNode, ctx: Ctx, depth: number): void {
  const unsupported = (reason: string, offset = ctx.base): void => {
    ctx.stmt.unanalyzed.push({ offset, reason });
  };
  if (depth > 0) return unsupported('Nested DO blocks are not analyzed.');
  const items = Array.isArray(node.args) ? node.args : [];
  let body: string | undefined;
  let language = 'plpgsql';
  for (const item of items) {
    const el = isNode(item) && isNode(item.DefElem) ? item.DefElem : undefined;
    const value = str(el?.arg);
    if (el?.defname === 'as') body = value;
    if (el?.defname === 'language' && value) language = value.toLowerCase();
  }
  if (language !== 'plpgsql' || body === undefined) return unsupported('Only plpgsql DO blocks are analyzed.');

  let parsed: unknown;
  try {
    parsed = parsePlPgSQLSync(text);
  } catch {
    return unsupported('The body of this DO block could not be parsed.');
  }
  const bodyStart = text.indexOf(body);
  // A quoted body with '' escapes does not appear verbatim. Report on the block itself then.
  const lineStart = (line: number): number => {
    if (bodyStart < 0) return 0;
    let index = bodyStart;
    for (let i = 1; i < line; i++) {
      const eol = text.indexOf('\n', index);
      if (eol < 0) break;
      index = eol + 1;
    }
    return index;
  };

  walk(parsed, (n) => {
    const dynamic = n.PLpgSQL_stmt_dynexecute ?? n.PLpgSQL_stmt_dynfors;
    if (isNode(dynamic)) {
      const line = typeof dynamic.lineno === 'number' ? dynamic.lineno : 1;
      unsupported('Dynamic SQL (EXECUTE) cannot be analyzed statically.', ctx.base + lineStart(line));
      return false;
    }
    // FOR loops can also run DML with RETURNING.
    const exec = n.PLpgSQL_stmt_execsql ?? n.PLpgSQL_stmt_fors;
    if (!isNode(exec)) return;
    const holder = exec.sqlstmt ?? exec.query;
    const expr = isNode(holder) && isNode(holder.PLpgSQL_expr) ? holder.PLpgSQL_expr : undefined;
    const query = typeof expr?.query === 'string' ? expr.query : undefined;
    if (query === undefined) return;
    const from = lineStart(typeof exec.lineno === 'number' ? exec.lineno : 1);
    const found = bodyStart < 0 ? -1 : text.indexOf(query, from);
    const inner = ctx.base + (found >= 0 ? found : from);
    try {
      const sub = adapt(query, inner, depth + 1);
      ctx.stmt.ops.push(...sub.ops);
      ctx.stmt.facts.push(...sub.facts);
      ctx.stmt.locks.push(...sub.locks);
      ctx.stmt.session.push(...sub.session);
      ctx.stmt.unanalyzed.push(...sub.unanalyzed);
    } catch (e) {
      unsupported(e instanceof SqlParseError ? e.reason : 'This statement could not be parsed.', inner);
    }
    return;
  });
}
