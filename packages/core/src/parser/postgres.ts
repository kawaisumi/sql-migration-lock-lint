import { timeoutMs } from '../lock-timeout.js';
import { loadModule, parsePlPgSQLSync, parseSync } from 'libpg-query';
import { displayName, namePart } from '../sql-text.js';
import type { ColumnType, IndexDef, PgLock, SourceRange, Statement } from '../types.js';
import { SqlParseError } from './error.js';
import { POSTGRES_FUNCTIONS } from './builtin-functions.js';
import { UNKNOWN_SCHEMA } from '../history.js';
import { splitTopLevel } from './cursor.js';
import { blankNonTokens, lex, type RawStatement, type Token } from './lexer.js';
import { FIXED_FUNCTIONS, VOLATILE_FUNCTIONS } from './postgres-functions.js';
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
  stmt.tokens = raw.tokens;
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
    tokens: [],
    unanalyzed: [],
    unchecked: [],
    noTransaction: [],
    long: [],
  };
  const { ast, toIndex } = parseText(text, base);
  const ctx: Ctx = { stmt, text, base, toIndex, insideBlock: depth > 0 };

  const root = isNode(ast) ? ast : {};
  collectDdl(root, ctx);
  collectFacts(root, ctx);
  collectCalls(root, ctx);
  for (const l of stmt.locks) l.offset = base;
  if (isNode(root.DoStmt)) analyzeDoBlock(text, root.DoStmt, ctx, depth);
  return stmt;
}

interface Ctx {
  stmt: Statement;
  text: string;
  base: number;
  /** libpg-query reports UTF-8 byte offsets. JavaScript strings are UTF-16. */
  toIndex: (byte: number) => number;
  /** The statement is part of a DO block. */
  insideBlock: boolean;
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
  const name = namePart(String(rel.relname ?? ''));
  return typeof rel.schemaname === 'string' ? `${namePart(rel.schemaname)}.${name}` : name;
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
  return strings(list).map(namePart).join('.');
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

/**
 * Statements that need no rule. Each one was looked at: it runs no code of its
 * own, changes no meaning of later SQL, and takes no lock on an existing table
 * for longer than a moment. What is not listed is unchecked, so when in doubt
 * leave it out. An entry stands for all of its forms: those that differ are
 * handled in collectDdl. regressions.test.ts holds a copy of this list.
 */
export const HARMLESS = new Set(
  (
    'SelectStmt InsertStmt UpdateStmt DeleteStmt CopyStmt ExplainStmt TransactionStmt VariableSetStmt VariableShowStmt GrantStmt ' +
    'GrantRoleStmt CommentStmt CreateSeqStmt AlterSeqStmt CreateSchemaStmt CreateEnumStmt CompositeTypeStmt AlterEnumStmt ' +
    'CreateDomainStmt CreateFunctionStmt CreateRoleStmt ' +
    'CreateStatsStmt AlterStatsStmt ViewStmt NotifyStmt ListenStmt UnlistenStmt DiscardStmt DeallocateStmt PrepareStmt ' +
    'AlterDefaultPrivilegesStmt CheckPointStmt ConstraintsSetStmt DeclareCursorStmt FetchStmt ClosePortalStmt DoStmt'
  ).split(' '),
);

/** ALTER of something other than a table: "object subcommand". */
const HARMLESS_ALTER = new Set([
  'INDEX SetRelOptions', 'INDEX ResetRelOptions', 'INDEX SetStatistics', 'INDEX AttachPartition', 'VIEW ColumnDefault', 'TYPE AddColumn',
]);

/**
 * ALTER TABLE subcommands that a rule looks at, or that change neither what
 * running code sees nor what it may write. The rest is harmless on a new table only.
 */
const HARMLESS_ALTER_TABLE = new Set(
  (
    'AddColumn DropColumn AlterColumnType SetNotNull DropNotNull AddConstraint ValidateConstraint AttachPartition SetExpression SetLogged SetUnLogged ' +
    'SetTableSpace SetAccessMethod SetStatistics SetOptions ResetOptions SetStorage SetCompression ClusterOn DropCluster'
  )
    .split(' ')
    .map((x) => `AT_${x}`),
);
/** WITH (...) of a table. Left out is user_catalog_table. */
const TABLE_OPTIONS = /^(fillfactor|parallel_workers|toast_tuple_target|vacuum_\w+|autovacuum_\w+|log_autovacuum_\w+)$/;

/** Extensions that come with the server or are widely used, and only add functions and types. */
const KNOWN_EXTENSIONS = new Set(
  'uuid-ossp pgcrypto citext hstore pg_trgm btree_gin btree_gist unaccent ltree intarray fuzzystrmatch pg_stat_statements tablefunc cube earthdistance postgis vector'.split(' '),
);

/** Operators of the server. Any other one calls a function that an extension or a user wrote. */
const OPERATORS = new Set(
  '+ - * / % ^ = <> != < > <= >= || ~ ~* !~ !~* ~~ ~~* !~~ !~~* && @> <@ ? ?| ?& -> ->> #> #>> #- @? @@ & | # << >> &< &> -|- ^@ |/ ||/ @ <<= >>='.split(' '),
);

/** Settings that change neither the meaning of later SQL nor its locks. Those with an effect are handled in collectSetting. */
const HARMLESS_SETTINGS =
  /^(statement_timeout|transaction_timeout|idle_in_transaction_session_timeout|idle_session_timeout|deadlock_timeout|client_min_messages|timezone|work_mem|maintenance_work_mem|max_parallel_\w+|check_function_bodies|row_security|xmloption|default_tablespace|default_table_access_method|default_with_oids|application_name|bytea_output|extra_float_digits|synchronous_commit|escape_string_warning|jit|enable_\w+|random_page_cost|effective_\w+|log_\w+|transaction|session characteristics|transaction_isolation|transaction_read_only|default_transaction_isolation|constraints)$/;

const NODE_NAMES: Record<string, string> = {
  AlterFunctionStmt: 'ALTER FUNCTION',
  AlterOwnerStmt: 'OWNER TO',
  AlterRoleStmt: 'ALTER ROLE',
  DropRoleStmt: 'DROP ROLE',
  AlterDomainStmt: 'ALTER DOMAIN',
  AlterTableMoveAllStmt: 'ALTER ... ALL IN TABLESPACE',
  CallStmt: 'CALL',
  DropOwnedStmt: 'DROP OWNED',
  ExecuteStmt: 'EXECUTE',
  MergeStmt: 'MERGE',
  ReassignOwnedStmt: 'REASSIGN OWNED',
  AlterSystemStmt: 'ALTER SYSTEM',
  CreateCastStmt: 'CREATE CAST',
};

function collectDdl(root: AstNode, ctx: Ctx): void {
  const { ops, locks, session, unchecked, noTransaction } = ctx.stmt;
  const offset = ctx.base;
  const uncheckedAs = (what: string): void => {
    unchecked.push({ offset, what });
  };
  const needsNoTransaction = (what: string): void => {
    noTransaction.push({ offset, what, insideBlock: ctx.insideBlock });
  };

  const alter = root.AlterTableStmt;
  if (isNode(alter)) {
    const table = relName(alter.relation);
    const cmds = (Array.isArray(alter.cmds) ? alter.cmds : []).flatMap((c) =>
      isNode(c) && isNode(c.AlterTableCmd) ? [c.AlterTableCmd] : [],
    );
    // ALTER INDEX, SEQUENCE, VIEW and TYPE share this node, and only tables have rules.
    if (alter.objtype !== 'OBJECT_TABLE') {
      const type = String(alter.objtype).slice(7);
      const harmless = (c: AstNode): boolean => HARMLESS_ALTER.has(`${type} ${String(c.subtype).slice(3)}`) && c.behavior !== 'DROP_CASCADE';
      if (!cmds.every(harmless)) uncheckedAs(`This ALTER ${type.replaceAll('_', ' ')} action`);
      return;
    }
    const clauses = clauseTokens(ctx, cmds.length);
    cmds.forEach((cmd, i) => collectAlterCommand(cmd, table, ctx, clauses[i] ?? []));
    return;
  }

  const create = root.CreateStmt;
  if (isNode(create)) {
    const table = relName(create.relation);
    const columns = new Map<string, ColumnType>();
    const indexes: IndexDef[] = [];
    const referenced = new Set<string>();
    const constraint = (c: AstNode, column?: string): void => {
      const cols = column !== undefined ? [column] : strings(c.keys);
      if (c.contype === 'CONSTR_FOREIGN') referenced.add(relName(c.pktable));
      if (c.contype === 'CONSTR_PRIMARY' || c.contype === 'CONSTR_UNIQUE') {
        const primary = c.contype === 'CONSTR_PRIMARY';
        const name = `${table.split('.').at(-1)}${primary ? '_pkey' : `_${cols.join('_')}_key`}`;
        indexes.push({
          kind: primary ? 'primary' : 'unique',
          columns: cols,
          name: typeof c.conname === 'string' ? c.conname : name,
        });
      }
    };
    for (const e of Array.isArray(create.tableElts) ? create.tableElts : []) {
      if (!isNode(e)) continue;
      if (isNode(e.Constraint)) constraint(e.Constraint);
      const def = isNode(e.ColumnDef) ? e.ColumnDef : undefined;
      if (!def) continue;
      const type = typeOf(def.typeName);
      const column = String(def.colname);
      const parts = constraintsOf(def);
      for (const c of parts) constraint(c, column);
      if (!type) continue;
      if (parts.some((c) => c.contype === 'CONSTR_NOTNULL' || c.contype === 'CONSTR_PRIMARY')) type.notNull = true;
      if (parts.some((c) => c.contype === 'CONSTR_DEFAULT')) type.hasDefault = true;
      if (/^(big|small)?serial$/.test(type.base) || parts.some((c) => c.contype === 'CONSTR_IDENTITY')) type.autoIncrement = true;
      columns.set(column, type);
    }
    ops.push({
      op: 'create_table',
      table,
      ifNotExists: Boolean(create.if_not_exists) || ctx.insideBlock,
      columns,
      indexes,
      offset,
      ...(isNode(create.relation) && create.relation.relpersistence === 't' ? { temporary: true } : {}),
      ...(create.oncommit === 'ONCOMMIT_DROP' ? { untilCommit: true } : {}),
    });
    for (const target of referenced) {
      if (target !== table) locks.push({ table: target, lock: 'SHARE ROW EXCLUSIVE', what: 'CREATE TABLE ... REFERENCES' });
    }
    // A new partition locks its parent.
    if (create.partbound && Array.isArray(create.inhRelations)) {
      const parent = create.inhRelations[0];
      if (isNode(parent)) locks.push({ table: relName(parent.RangeVar), lock: 'ACCESS EXCLUSIVE', what: 'CREATE TABLE ... PARTITION OF' });
    }
    return;
  }

  const createAs = root.CreateTableAsStmt;
  if (isNode(createAs) && isNode(createAs.into)) {
    const rel = createAs.into.rel;
    ops.push({
      op: 'create_table',
      table: relName(rel),
      ifNotExists: Boolean(createAs.if_not_exists) || ctx.insideBlock,
      offset,
      ...(isNode(rel) && rel.relpersistence === 't' ? { temporary: true } : {}),
      ...(createAs.into.onCommit === 'ONCOMMIT_DROP' ? { untilCommit: true } : {}),
    });
    return;
  }

  const domain = root.CreateDomainStmt;
  if (isNode(domain)) {
    const constrained = Array.isArray(domain.constraints) && domain.constraints.some((c) => isNode(c) && isNode(c.Constraint) && /CHECK|NOTNULL/.test(String(c.Constraint.contype)));
    ops.push({ op: 'create_domain', name: qualified(domain.domainname), constrained, offset });
    return;
  }

  const index = root.IndexStmt;
  if (isNode(index)) {
    const expressions: string[] = [];
    const columns: string[] = [];
    for (const p of Array.isArray(index.indexParams) ? index.indexParams : []) {
      const elem = isNode(p) && isNode(p.IndexElem) ? p.IndexElem : undefined;
      if (typeof elem?.name === 'string') columns.push(elem.name);
      const w = wrapper(elem?.expr);
      if (w) expressions.push(`${w.fn}(${w.column})`);
    }
    const name = typeof index.idxname === 'string' ? index.idxname : undefined;
    ops.push({
      op: 'create_index',
      ...(index.if_not_exists || ctx.insideBlock ? { ifNotExists: true } : {}),
      table: relName(index.relation),
      concurrently: Boolean(index.concurrent),
      expressions,
      index: { kind: index.unique ? 'unique' : 'index', columns, ...(name !== undefined ? { name } : {}) },
      offset,
      ...(name !== undefined ? { name } : {}),
    });
    if (index.concurrent) needsNoTransaction('CREATE INDEX CONCURRENTLY');
    else locks.push({ table: relName(index.relation), lock: 'SHARE', what: 'CREATE INDEX' });
    return;
  }

  const drop = root.DropStmt;
  if (isNode(drop)) {
    const type = String(drop.removeType);
    const lists = (Array.isArray(drop.objects) ? drop.objects : []).map((o) => (isNode(o) && isNode(o.List) ? o.List.items : [o]));
    const names = lists.map(qualified);
    if (type === 'OBJECT_INDEX') {
      ops.push({ op: 'drop_index', names, concurrently: Boolean(drop.concurrent), offset });
      if (drop.concurrent) needsNoTransaction('DROP INDEX CONCURRENTLY');
    } else if (type === 'OBJECT_TABLE') {
      ops.push({ op: 'drop_table', tables: names, offset, ...(drop.behavior === 'DROP_CASCADE' ? { cascade: true } : {}) });
      for (const table of names) locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'DROP TABLE' });
    } else if (type === 'OBJECT_SEQUENCE' && drop.behavior !== 'DROP_CASCADE') {
      ops.push({ op: 'drop_sequence', offset });
    } else if (type === 'OBJECT_TRIGGER' || type === 'OBJECT_POLICY' || type === 'OBJECT_RULE') {
      const what = `DROP ${type.slice(7)}`;
      for (const l of lists) {
        const table = qualified((l as unknown[]).slice(0, -1));
        locks.push({ table, lock: 'ACCESS EXCLUSIVE', what });
        // Without its last policy a table shows no rows.
        unchecked.push({ offset, what, table });
      }
    } else if (type === 'OBJECT_SCHEMA' && drop.behavior === 'DROP_CASCADE') {
      for (const name of names) ops.push({ op: 'drop_data', what: 'DROP SCHEMA ... CASCADE', name, offset });
    } else if (drop.behavior === 'DROP_CASCADE') {
      // CASCADE can remove columns, triggers and whole tables.
      uncheckedAs(`DROP ${type.slice(7).replaceAll('_', ' ')} ... CASCADE`);
    } else if (type === 'OBJECT_FOREIGN_TABLE' || type === 'OBJECT_MATVIEW') {
      uncheckedAs(`DROP ${type === 'OBJECT_MATVIEW' ? 'MATERIALIZED VIEW' : 'FOREIGN TABLE'}`);
    } else if (!/^OBJECT_(SCHEMA|VIEW|SEQUENCE|TYPE|DOMAIN|FUNCTION|PROCEDURE|ROUTINE|AGGREGATE|EXTENSION|STATISTIC_EXT|COLLATION)$/.test(type)) {
      uncheckedAs(`DROP ${type.slice(7).replaceAll('_', ' ')}`);
    }
    return;
  }

  const rename = root.RenameStmt;
  if (isNode(rename)) {
    const kind = String(rename.renameType).slice(7);
    // Names that no query uses.
    const internal = /^(INDEX|TABCONSTRAINT|DOMCONSTRAINT|TRIGGER|POLICY|RULE|EVENT_TRIGGER|STATISTIC_EXT)$/.test(kind);
    if (!internal && !/^(TABLE|COLUMN)$/.test(kind)) uncheckedAs(`Renaming this ${kind.toLowerCase().replaceAll('_', ' ')}`);
    else if (kind === 'COLUMN' && rename.relationType !== 'OBJECT_TABLE') uncheckedAs('Renaming this column');
    if (!isNode(rename.relation)) return;
    const table = relName(rename.relation);
    const to = namePart(String(rename.newname ?? ''));
    if (rename.renameType === 'OBJECT_INDEX') {
      const schema = table.includes('.') ? `${table.slice(0, table.indexOf('.'))}.` : '';
      ops.push({ op: 'rename_index', from: table, to: schema + to, offset });
    } else if (rename.renameType === 'OBJECT_TABLE') {
      const schema = table.includes('.') ? `${table.slice(0, table.indexOf('.'))}.` : '';
      ops.push({ op: 'rename_table', from: table, to: schema + to, offset });
      locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'RENAME' });
    } else if (rename.renameType === 'OBJECT_COLUMN' && rename.relationType === 'OBJECT_TABLE') {
      ops.push({ op: 'rename_column', table, column: String(rename.subname ?? ''), to, offset });
      locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'RENAME COLUMN' });
    } else if (/^OBJECT_(TABCONSTRAINT|TRIGGER|POLICY|RULE)$/.test(String(rename.renameType))) {
      locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'RENAME' });
      if (kind === 'TABCONSTRAINT') ops.push({ op: 'rename_constraint', table, offset });
    }
    return;
  }

  const alterEnum = root.AlterEnumStmt;
  if (isNode(alterEnum) && alterEnum.oldVal !== undefined) return uncheckedAs('Renaming this enum value');

  const move = root.AlterObjectSchemaStmt;
  if (isNode(move)) {
    if (move.objectType === 'OBJECT_TABLE' && isNode(move.relation)) {
      const from = relName(move.relation);
      ops.push({ op: 'rename_table', from, to: `${namePart(String(move.newschema ?? ''))}.${from.split('.').at(-1)}`, offset });
      locks.push({ table: from, lock: 'ACCESS EXCLUSIVE', what: 'SET SCHEMA' });
    } else uncheckedAs('SET SCHEMA');
    return;
  }

  const truncate = root.TruncateStmt;
  if (isNode(truncate) && Array.isArray(truncate.relations)) {
    const tables = truncate.relations.map((r) => (isNode(r) ? relName(r.RangeVar) : ''));
    ops.push({ op: 'truncate', tables, offset, ...(truncate.behavior === 'DROP_CASCADE' ? { cascade: true } : {}) });
    for (const table of tables) {
      locks.push({ table, lock: 'ACCESS EXCLUSIVE', what: 'TRUNCATE' });
    }
    return;
  }

  const explicit = root.LockStmt;
  if (isNode(explicit)) {
    const mode = Number(explicit.mode);
    for (const r of Array.isArray(explicit.relations) ? explicit.relations : []) {
      if (isNode(r) && mode === 8) locks.push({ table: relName(r.RangeVar), lock: 'ACCESS EXCLUSIVE', what: 'LOCK TABLE' });
    }
    // SHARE and above block writes until the transaction ends.
    if (mode >= 5) uncheckedAs('LOCK TABLE');
    return;
  }

  for (const [node, what, lock] of [
    ['CreateTrigStmt', 'CREATE TRIGGER', 'SHARE ROW EXCLUSIVE'],
    ['CreatePolicyStmt', 'CREATE POLICY', 'ACCESS EXCLUSIVE'],
    ['AlterPolicyStmt', 'ALTER POLICY', 'ACCESS EXCLUSIVE'],
    ['RuleStmt', 'CREATE RULE', 'ACCESS EXCLUSIVE'],
  ] as const) {
    const n = root[node];
    if (!isNode(n)) continue;
    const table = relName(n.relation ?? n.table);
    locks.push({ table, lock, what });
    // The action of a rule can write to any table.
    if (node === 'RuleStmt') uncheckedAs(what);
    // A permissive policy only lets more rows through.
    else if (node === 'AlterPolicyStmt' || (node === 'CreatePolicyStmt' && !n.permissive)) unchecked.push({ offset, what, table });
    return;
  }

  const refresh = root.RefreshMatViewStmt;
  if (isNode(refresh)) {
    if (!refresh.concurrent) {
      ops.push({ op: 'rewrite', table: relName(refresh.relation), kind: 'refresh', what: 'REFRESH MATERIALIZED VIEW', offset });
    }
    return;
  }

  const vacuum = root.VacuumStmt;
  if (isNode(vacuum)) {
    if (vacuum.is_vacuumcmd) needsNoTransaction('VACUUM');
    if (!hasOption(vacuum.options, 'full')) return;
    const rels = Array.isArray(vacuum.rels) ? vacuum.rels : [];
    const names = rels.map((r) => (isNode(r) && isNode(r.VacuumRelation) ? relName(r.VacuumRelation.relation) : ''));
    for (const table of names.length > 0 ? names : ['']) ops.push({ op: 'rewrite', table, kind: 'vacuum-full', what: 'VACUUM FULL', offset });
    return;
  }

  const cluster = root.ClusterStmt;
  if (isNode(cluster)) {
    ops.push({ op: 'rewrite', table: relName(cluster.relation), kind: 'cluster', what: 'CLUSTER', offset });
    return;
  }

  const reindex = root.ReindexStmt;
  if (isNode(reindex)) {
    const kind = String(reindex.kind).replace('REINDEX_OBJECT_', '');
    if (hasOption(reindex.params, 'concurrently')) needsNoTransaction('REINDEX CONCURRENTLY');
    else ops.push({ op: 'reindex', what: kind, name: isNode(reindex.relation) ? relName(reindex.relation) : namePart(String(reindex.name ?? '')), offset });
    return;
  }

  const dropDatabase = root.DropdbStmt;
  if (isNode(dropDatabase)) {
    ops.push({ op: 'drop_data', what: 'DROP DATABASE', name: namePart(String(dropDatabase.dbname ?? '')), offset });
    return;
  }

  const insert = root.InsertStmt;
  if (isNode(insert)) {
    const query = isNode(insert.selectStmt) && isNode(insert.selectStmt.SelectStmt) ? insert.selectStmt.SelectStmt : undefined;
    if (query && (query.fromClause || query.op !== 'SETOP_NONE')) ctx.stmt.long.push({ offset, what: 'INSERT ... SELECT' });
    return;
  }
  const copy = root.CopyStmt;
  if (isNode(copy)) {
    ctx.stmt.long.push({ offset, what: 'COPY' });
    if (copy.is_from && !copy.is_program && copy.filename === undefined) {
      ctx.stmt.unanalyzed.push({ offset, reason: 'After COPY ... FROM stdin the client sends the next lines as data. They cannot be told from SQL here. Move the data into its own file, or use INSERT.' });
    }
    if (!copy.is_from && copy.filename !== undefined && !copy.is_program) uncheckedAs('The file on the server that COPY writes');
    if (copy.is_program) uncheckedAs('The program that COPY starts');
    return;
  }

  const tx = root.TransactionStmt;
  if (isNode(tx)) {
    if (tx.kind === 'TRANS_STMT_BEGIN' || tx.kind === 'TRANS_STMT_START') session.push({ effect: 'begin' });
    else if (tx.kind === 'TRANS_STMT_COMMIT' || tx.kind === 'TRANS_STMT_PREPARE') {
      session.push({ effect: 'end' });
      if (tx.chain) session.push({ effect: 'begin' });
    } else if (tx.kind === 'TRANS_STMT_ROLLBACK') {
      session.push({ effect: 'end', rollback: true });
      if (tx.chain) session.push({ effect: 'begin' });
    } else if (tx.kind === 'TRANS_STMT_ROLLBACK_TO') session.push({ effect: 'rollback_to' });
    // The locks of a prepared transaction stay until someone ends it.
    if (!/^TRANS_STMT_(BEGIN|START|COMMIT|ROLLBACK|ROLLBACK_TO|SAVEPOINT|RELEASE)$/.test(String(tx.kind))) uncheckedAs('A prepared transaction');
    return;
  }

  const set = root.VariableSetStmt;
  if (isNode(set)) {
    const local = Boolean(set.is_local);
    const args = Array.isArray(set.args) ? set.args : [];
    if (set.kind === 'VAR_RESET_ALL') {
      session.push({ effect: 'lock_timeout', ms: undefined, local: false }, { effect: 'schema', name: undefined, local: false });
    } else collectSetting(String(set.name), set.kind === 'VAR_SET_VALUE' ? (args.length > 1 ? args.map((a) => constant(a) ?? '').join(',') : (constant(args[0]) ?? null)) : undefined, local, ctx);
    return;
  }

  const discard = root.DiscardStmt;
  if (isNode(discard)) {
    const all = discard.target === 'DISCARD_ALL';
    if (all || discard.target === 'DISCARD_TEMP') session.push({ effect: 'discard', all });
    return;
  }

  const later = root.AlterRoleSetStmt ?? root.AlterDatabaseSetStmt;
  if (isNode(later)) {
    const setting = isNode(later.setstmt) ? later.setstmt : {};
    const name = String(setting.name ?? '').toLowerCase();
    if (Object.hasOwn(QUOTING_SETTINGS, name)) collectSetting(name, setting.kind === 'VAR_SET_VALUE' ? (constant((setting.args as unknown[])?.[0]) ?? null) : undefined, false, ctx);
    else uncheckedAs('A setting for later connections');
    return;
  }

  const newSchema = root.CreateSchemaStmt;
  // "$user" comes first in the default search_path, so new tables may land in this schema.
  if (isNode(newSchema)) session.push({ effect: 'schema', name: UNKNOWN_SCHEMA, local: false, byRole: true });
  if (isNode(newSchema) && Array.isArray(newSchema.schemaElts) && newSchema.schemaElts.length > 0) {
    uncheckedAs('The statements inside CREATE SCHEMA');
    return;
  }
  const explain = root.ExplainStmt;
  if (isNode(explain)) {
    // EXPLAIN ANALYZE runs it.
    if (!/^(Select|Insert|Update|Delete)Stmt$/.test(Object.keys(isNode(explain.query) ? explain.query : {})[0] ?? '')) uncheckedAs('The statement inside EXPLAIN');
    return;
  }
  const grant = root.GrantStmt ?? root.GrantRoleStmt;
  if (isNode(grant)) {
    if (grant.is_grant) return;
    const tables = grant.targtype === 'ACL_TARGET_OBJECT' && grant.objtype === 'OBJECT_TABLE' && Array.isArray(grant.objects) ? grant.objects : [undefined];
    for (const t of tables) unchecked.push({ offset, what: 'REVOKE', ...(isNode(t) && isNode(t.RangeVar) ? { table: relName(t.RangeVar) } : {}) });
    return;
  }
  const newSequence = root.CreateSeqStmt;
  if (isNode(newSequence)) {
    const isTemporary = isNode(newSequence.sequence) && newSequence.sequence.relpersistence === 't';
    if (!newSequence.if_not_exists && !ctx.insideBlock && !isTemporary) ops.push({ op: 'create_sequence', name: relName(newSequence.sequence), offset });
    return;
  }
  const sequence = root.AlterSeqStmt;
  if (isNode(sequence)) {
    const options = (Array.isArray(sequence.options) ? sequence.options : []).map((o) => (isNode(o) && isNode(o.DefElem) ? o.DefElem.defname : undefined));
    // RESTART hands out old numbers again, and OWNED BY lets the sequence go with a table.
    if (!options.every((o) => o === 'increment' || o === 'cache')) unchecked.push({ offset, what: 'This ALTER SEQUENCE action', sequence: relName(sequence.sequence) });
    return;
  }
  const alterDomain = root.AlterDomainStmt;
  if (isNode(alterDomain)) {
    const kind = isNode(alterDomain.def) && isNode(alterDomain.def.Constraint) ? alterDomain.def.Constraint : undefined;
    // Dropping something, a new default and NOT VALID do not read the tables that use the domain.
    if (!/^[TNX]$/.test(String(alterDomain.subtype)) && !kind?.skip_validation) uncheckedAs('ALTER DOMAIN');
    return;
  }
  const define = root.DefineStmt;
  if (isNode(define)) {
    if (define.kind !== 'OBJECT_COLLATION') uncheckedAs(`CREATE ${String(define.kind).slice(7).replace(/^TS/, 'TEXT SEARCH ')}`);
    return;
  }
  const extension = root.CreateExtensionStmt;
  if (isNode(extension)) {
    if (!KNOWN_EXTENSIONS.has(String(extension.extname))) uncheckedAs('The script of this extension');
    return;
  }
  const fn = root.CreateFunctionStmt;
  if (isNode(fn) && POSTGRES_FUNCTIONS.has(strings(fn.funcname).at(-1) ?? '')) return uncheckedAs('A function with the name of a built-in one');
  if (isNode(fn) && fn.replace && isNode(fn.returnType) && /trigger$/.test(strings(fn.returnType.names).at(-1) ?? '')) {
    return uncheckedAs('What existing triggers do with the new function');
  }
  const node = Object.keys(root)[0] ?? '';
  if (!HARMLESS.has(node)) uncheckedAs(Object.hasOwn(NODE_NAMES, node) ? NODE_NAMES[node]! : 'This statement');
}

/** Function calls that change the session, or that can do anything. */
function collectCalls(root: AstNode, ctx: Ctx): void {
  // CALL is unchecked as a whole, and the body of a function does not run yet.
  if (isNode(root.CallStmt) || isNode(root.CreateFunctionStmt)) return;
  const { stmt } = ctx;
  const seen = new Set<string>();
  const trigger = root.CreateTrigStmt;
  if (isNode(trigger) && !TRIGGER_FUNCTIONS.test(strings(trigger.funcname).at(-1) ?? '')) {
    stmt.unchecked.push({ offset: ctx.base, what: 'What the trigger does with later writes' });
  }
  walk(root, (n) => {
    const written = n.InsertStmt ?? n.UpdateStmt ?? n.DeleteStmt ?? n.MergeStmt ?? (isNode(n.CopyStmt) && n.CopyStmt.is_from ? n.CopyStmt : undefined);
    if (isNode(written) && CATALOG.test(relName(written.relation)) && !UPDATES_SETTINGS.test(relName(written.relation)) && !seen.has('catalog')) {
      seen.add('catalog');
      stmt.unchecked.push({ offset: ctx.base, what: 'A change of the system catalog' });
    }
    const target = isNode(n.UpdateStmt) ? relName(n.UpdateStmt.relation) : '';
    if (UPDATES_SETTINGS.test(target)) stmt.unanalyzed.push({ offset: ctx.base, reason: UNKNOWN_SETTING });
    const operator = isNode(n.A_Expr) && !/BETWEEN|NULLIF/.test(String(n.A_Expr.kind)) ? strings(n.A_Expr.name) : [];
    if (operator.length > 0 && !(OPERATORS.has(operator.at(-1)!) && (operator.length === 1 || operator[0] === 'pg_catalog')) && !seen.has('operator')) {
      seen.add('operator');
      stmt.unchecked.push({ offset: ctx.base, what: 'An operator that is not part of the server' });
    }
    const call = n.FuncCall;
    if (!isNode(call)) return;
    const names = strings(call.funcname);
    const name = names.at(-1) ?? '';
    const builtin = names.length === 1 || names[0] === 'pg_catalog';
    if (builtin && name === 'set_config') {
      const args = Array.isArray(call.args) ? call.args : [];
      const setting = constant(args[0]);
      const isLocal = isNode(args[2]) && isNode(args[2].A_Const) ? args[2].A_Const.boolval : undefined;
      const runs = isPlainCall(root, call) && isNode(isLocal);
      if (setting === undefined) stmt.unanalyzed.push({ offset: ctx.base, reason: UNKNOWN_SETTING });
      else if (runs) collectSetting(setting, constant(args[1]) ?? null, isLocal.boolval === true, ctx);
      else collectSetting(setting, constant(args[1]) ?? null, false, ctx, false);
      return;
    }
    const full = names.map(namePart).join('.');
    if ((builtin && POSTGRES_FUNCTIONS.has(name)) || seen.has(full)) return;
    seen.add(full);
    stmt.unchecked.push({ offset: ctx.base, what: `The function ${displayName(full)}` });
  });
}

const CATALOG = /^((pg_catalog|information_schema)\.|(.*\.)?pg_(?!temp\.))/;
const UPDATES_SETTINGS = /^(?:pg_catalog\.)?pg_settings$/;
const TRIGGER_FUNCTIONS = /^(suppress_redundant_updates_trigger|tsvector_update_trigger|tsvector_update_trigger_column)$/;

const UNKNOWN_SETTING =
  'This statement changes a setting whose name cannot be seen. It can change how quotes are read, the schema or the timeouts, so check the rest of the file by hand.';

/** Settings that decide where a string ends, with the values that leave it alone. */
const QUOTING_SETTINGS: Record<string, RegExp> = {
  standard_conforming_strings: /^(on|true|yes|1)$/i,
  // Left out are those in which the second byte of a character can be a backslash.
  client_encoding: /^(utf-?8|unicode|sql_ascii|latin-?\d+|iso[-_]?8859[-_]\d+|win(dows-?)?125\d|win866|win874|koi8-?[ru]?|euc[-_](cn|jp|jis_2004|kr|tw))$/i,
};

const HIDES_BUILTINS = 'A search_path that hides built-in functions';
const hidesBuiltins = (name: string, value: string | null | undefined): boolean => /^search_path$/i.test(name) && /,\s*"?pg_catalog"?\s*(,|$)/i.test(value ?? '');

/** SELECT f(...) and nothing else. Below EXPLAIN, WITH, CASE or WHERE a call may never run. */
function isPlainCall(root: AstNode, call: AstNode): boolean {
  const select = root.SelectStmt;
  if (!isNode(select) || select.op !== 'SETOP_NONE' || !Object.keys(select).every((k) => /^(?:targetList|limitOption|op)$/.test(k))) return false;
  return Array.isArray(select.targetList) && select.targetList.some((t) => isNode(t) && isNode(t.ResTarget) && isNode(t.ResTarget.val) && t.ResTarget.val.FuncCall === call);
}

/** value: undefined for RESET, DEFAULT, null for anything that is not a constant. */
function collectSetting(name: string, value: string | null | undefined, local: boolean, ctx: Ctx, runs = true): void {
  if (!runs || ctx.insideBlock) {
    // It may run or not, so both count: what it does, and that nothing is known afterwards.
    if (/^(?:lock_timeout|search_path)$/i.test(name)) {
      if (hidesBuiltins(name, value)) ctx.stmt.unchecked.push({ offset: ctx.base, what: HIDES_BUILTINS });
      [value, local] = [null, false];
    }
  }
  const { session, unanalyzed } = ctx.stmt;
  const setting = name.toLowerCase();
  if (setting === 'lock_timeout') session.push({ effect: 'lock_timeout', ms: timeoutMs(value), local });
  else if (setting === 'search_path') {
    // New tables go to the first schema of the list.
    if (value === null) return void session.push({ effect: 'schema', name: UNKNOWN_SCHEMA, local });
    // Otherwise pg_catalog comes first on its own.
    if (hidesBuiltins(setting, value)) ctx.stmt.unchecked.push({ offset: ctx.base, what: HIDES_BUILTINS });
    const first = (value ?? 'public').split(',')[0]!.trim().replace(/^"(.*)"$/, '$1');
    session.push({ effect: 'schema', name: first === 'public' || first === '$user' ? undefined : namePart(first), local });
  } else if (setting === 'session_replication_role') {
    if (value !== undefined && value !== 'origin') ctx.stmt.unchecked.push({ offset: ctx.base, what: 'Skipping triggers and foreign keys with session_replication_role' });
  } else if (Object.hasOwn(QUOTING_SETTINGS, setting) && value !== undefined && !QUOTING_SETTINGS[setting]!.test(value ?? '')) {
    unanalyzed.push({
      offset: ctx.base,
      reason: 'This setting changes how backslashes in string literals are read, so the statements after it may be split in the wrong place. Check the rest of the file by hand.',
    });
  } else if (setting === 'role' || setting === 'session_authorization') {
    // "$user" in the search_path now means another schema.
    session.push({ effect: 'schema', name: UNKNOWN_SCHEMA, local, byRole: true });
  } else if (value !== undefined && !Object.hasOwn(QUOTING_SETTINGS, setting) && !HARMLESS_SETTINGS.test(setting)) {
    ctx.stmt.unchecked.push({ offset: ctx.base, what: 'This setting' });
  }
}

function hasOption(options: unknown, name: string): boolean {
  return (Array.isArray(options) ? options : []).some((o) => {
    const def = isNode(o) && isNode(o.DefElem) ? o.DefElem : undefined;
    if (def?.defname !== name) return false;
    const arg = def.arg;
    const text = str(arg) ?? (isNode(arg) && isNode(arg.Integer) ? String(arg.Integer.ival ?? 0) : undefined);
    const off = isNode(arg) && isNode(arg.Boolean) ? arg.Boolean.boolval !== true : /^(off|false|0)$/i.test(text ?? '');
    return !off;
  });
}

function constraintsOf(def: AstNode): AstNode[] {
  return (Array.isArray(def.constraints) ? def.constraints : []).flatMap((c) => (isNode(c) && isNode(c.Constraint) ? [c.Constraint] : []));
}

/** Many subcommands have no location in the AST, so take them from the tokens. */
function clauseTokens(ctx: Ctx, count: number): Token[][] {
  const tokens = lex(ctx.text, 'postgres').statements[0]?.tokens ?? [];
  let i = 2;
  if (tokens[i]?.text === 'IF') i += 2;
  if (tokens[i]?.text === 'ONLY') i++;
  i++;
  while (tokens[i]?.text === '.') i += 2;
  if (tokens[i]?.text === '*') i++;
  const parts = splitTopLevel(tokens.slice(i));
  return parts.length === count ? parts : [];
}

/** Keywords that end the expression after DEFAULT. */
const AFTER_DEFAULT = /^(NOT|NULL|UNIQUE|PRIMARY|CHECK|REFERENCES|CONSTRAINT|GENERATED|COLLATE|DEFERRABLE|INITIALLY)$/;

/** Range from the keyword to the next constraint, without the keyword when skipKeyword is set. */
function rangeAfter(ctx: Ctx, clause: Token[], keyword: string, skipKeyword: boolean, stop?: RegExp): SourceRange | undefined {
  let depth = 0;
  let from: number | undefined;
  for (let i = 0; i < clause.length; i++) {
    const t = clause[i]!;
    if (t.type === 'op') depth += t.text === '(' ? 1 : t.text === ')' ? -1 : 0;
    if (depth > 0 || t.type !== 'word') continue;
    if (from === undefined) {
      if (t.text === keyword) from = i + (skipKeyword ? 1 : 0);
    } else if (stop?.test(t.text) && i > from && clause[i - 1]!.text !== 'SET') {
      return { start: ctx.base + clause[from]!.start, end: ctx.base + clause[i - 1]!.end };
    }
  }
  const first = from === undefined ? undefined : clause[from];
  return first && { start: ctx.base + first.start, end: ctx.base + clause[clause.length - 1]!.end };
}

function constant(node: unknown): string | undefined {
  if (isNode(node) && isNode(node.TypeCast)) return constant(node.TypeCast.arg);
  const c = isNode(node) && isNode(node.A_Const) ? node.A_Const : undefined;
  if (!c) return undefined;
  if (isNode(c.sval)) return String(c.sval.sval ?? '');
  if (isNode(c.ival)) return String(c.ival.ival ?? 0);
  if (isNode(c.fval)) return String(c.fval.fval);
  return undefined;
}

const CONSTRAINT_KINDS = {
  CONSTR_FOREIGN: 'foreign',
  CONSTR_CHECK: 'check',
  CONSTR_UNIQUE: 'unique',
  CONSTR_PRIMARY: 'primary',
  CONSTR_EXCLUSION: 'exclude',
  CONSTR_NOTNULL: 'not_null',
} as const;

function collectAlterCommand(cmd: AstNode, table: string, ctx: Ctx, clause: Token[]): void {
  const { ops, locks, unchecked, noTransaction } = ctx.stmt;
  const offset = ctx.base + (clause[0]?.start ?? 0);
  const subtype = String(cmd.subtype);
  const name = String(cmd.name ?? '');
  const def = isNode(cmd.def) ? cmd.def : {};
  let lock: PgLock = WEAKER_LOCKS[subtype] ?? 'ACCESS EXCLUSIVE';

  if (subtype === 'AT_AddColumn' && isNode(def.ColumnDef)) {
    collectAddColumn(def.ColumnDef, table, ctx, clause, offset, Boolean(cmd.missing_ok) || ctx.insideBlock);
  } else if (subtype === 'AT_DropColumn') {
    ops.push({ op: 'drop_column', table, column: name, offset, ...(cmd.behavior === 'DROP_CASCADE' ? { cascade: true } : {}) });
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
    const kind = Object.hasOwn(CONSTRAINT_KINDS, String(c.contype)) ? CONSTRAINT_KINDS[c.contype as keyof typeof CONSTRAINT_KINDS] : undefined;
    if (kind === undefined) unchecked.push({ offset, what: 'This constraint' });
    else {
      if (kind === 'foreign') {
        lock = 'SHARE ROW EXCLUSIVE';
        locks.push({ table: relName(c.pktable), lock, what: 'ADD FOREIGN KEY' });
      }
      if (kind === 'check' && !mentionsColumn(c.raw_expr)) unchecked.push({ offset, what: 'A CHECK that names no column' });
      const provesNotNull = kind === 'not_null' ? strings(c.keys)[0] : notNullColumn(c.raw_expr);
      const definition = rangeAfter(ctx, clause, { foreign: 'FOREIGN', check: 'CHECK', unique: 'UNIQUE', primary: 'PRIMARY', exclude: 'EXCLUDE', not_null: 'NOT' }[kind], false);
      ops.push({
        op: 'add_constraint',
        table,
        kind,
        columns: strings(kind === 'foreign' ? c.fk_attrs : c.keys),
        notValid: Boolean(c.skip_validation),
        usingIndex: typeof c.indexname === 'string',
        offset,
        ...(definition ? { definition } : {}),
        ...(kind === 'foreign' ? { references: relName(c.pktable), cascades: [c.fk_del_action, c.fk_upd_action].some((a) => /^[cnd]$/.test(String(a))) } : {}),
        ...(typeof c.conname === 'string' ? { name: c.conname } : {}),
        ...(provesNotNull !== undefined ? { provesNotNull } : {}),
        ...(ctx.insideBlock ? { maybeOld: true } : {}),
      });
    }
  } else if (subtype === 'AT_ValidateConstraint') {
    ops.push({ op: 'validate_constraint', table, name, offset });
    ctx.stmt.long.push({ offset, what: 'VALIDATE CONSTRAINT' });
  } else if (subtype === 'AT_DropConstraint') {
    ops.push({ op: 'drop_constraint', table, name, offset });
    if (cmd.behavior === 'DROP_CASCADE') unchecked.push({ offset, what: 'DROP CONSTRAINT ... CASCADE' });
  } else if (subtype === 'AT_DetachPartition' && isNode(def.PartitionCmd) && def.PartitionCmd.concurrent) {
    lock = 'SHARE UPDATE EXCLUSIVE';
    noTransaction.push({ offset, what: 'DETACH PARTITION CONCURRENTLY', insideBlock: ctx.insideBlock });
  } else if (subtype === 'AT_AttachPartition' && isNode(def.PartitionCmd)) {
    // Scanned under this lock, unless a CHECK already proves the bounds.
    locks.push({ table: relName(def.PartitionCmd.name), lock: 'ACCESS EXCLUSIVE', what: 'ATTACH PARTITION' });
    ops.push({ op: 'link_tables', tables: [table, relName(def.PartitionCmd.name)], offset });
    unchecked.push({ offset, what: 'ATTACH PARTITION' });
  } else if (subtype === 'AT_AddInherit') {
    ops.push({ op: 'link_tables', tables: [table, relName(def.RangeVar)], offset });
  } else if (/^AT_Set(Logged|UnLogged|TableSpace|AccessMethod)$/.test(subtype)) {
    const what = { AT_SetLogged: 'SET LOGGED', AT_SetUnLogged: 'SET UNLOGGED', AT_SetTableSpace: 'SET TABLESPACE' }[subtype] ?? 'SET ACCESS METHOD';
    ops.push({ op: 'rewrite', table, kind: 'storage', what, offset });
  } else if (subtype === 'AT_SetExpression') {
    ops.push({ op: 'rewrite', table, kind: 'stored-column', what: 'SET EXPRESSION', column: name, offset });
  }
  const options = isNode(def.List) && Array.isArray(def.List.items) ? def.List.items : [];
  const harmless =
    HARMLESS_ALTER_TABLE.has(subtype) ||
    // Without a definition it is DROP DEFAULT.
    (subtype === 'AT_ColumnDefault' && cmd.def !== undefined) ||
    (/^AT_(Set|Reset)RelOptions$/.test(subtype) && options.length > 0 && options.every((o) => isNode(o) && isNode(o.DefElem) && TABLE_OPTIONS.test(String(o.DefElem.defname))));
  if (!harmless) unchecked.push({ offset, what: 'This ALTER TABLE action', table, ...(subtype === 'AT_DropConstraint' ? { constraint: name } : {}) });
  locks.push({ table, lock, what: 'ALTER TABLE' });
}

/** NULL, also with a cast. As a default it is the same as none. */
function isNullConstant(expr: unknown): boolean {
  if (!isNode(expr)) return false;
  if (isNode(expr.TypeCast)) return isNullConstant(expr.TypeCast.arg);
  return isNode(expr.A_Const) && expr.A_Const.isnull === true;
}

function collectAddColumn(def: AstNode, table: string, ctx: Ctx, clause: Token[], offset: number, ifNotExists: boolean): void {
  const { ops } = ctx.stmt;
  const column = String(def.colname);
  const type = typeOf(def.typeName) ?? { base: 'unknown', args: [] };
  const constraints = constraintsOf(def);
  const has = (kind: string): AstNode | undefined => constraints.find((c) => c.contype === kind);
  const defaultValue = has('CONSTR_DEFAULT');
  const serial = /^(big|small)?serial$/.test(type.base);
  if (has('CONSTR_NOTNULL') || has('CONSTR_PRIMARY')) type.notNull = true;
  if (defaultValue && !isNullConstant(defaultValue.raw_expr)) type.hasDefault = true;
  if (serial || has('CONSTR_IDENTITY')) type.autoIncrement = true;
  const generated = has('CONSTR_GENERATED');
  if (generated) type.generated = generated.generated_kind === 'v' ? 'VIRTUAL' : 'STORED';
  ops.push({ op: 'add_column', table, column, type, offset, ...(ifNotExists ? { ifNotExists } : {}) });

  const rewrite = (kind: Extract<Statement['ops'][number], { op: 'rewrite' }>['kind'], what: string): void => {
    const defaultRange = defaultValue && rangeAfter(ctx, clause, 'DEFAULT', true, AFTER_DEFAULT);
    ops.push({ op: 'rewrite', table, kind, what, column, type, offset, notNull: Boolean(type.notNull), ...(defaultRange ? { defaultRange } : {}) });
  };
  if (type.autoIncrement) rewrite('sequence', serial ? type.base.toUpperCase() : 'GENERATED AS IDENTITY');
  else if (generated && generated.generated_kind !== 'v') rewrite('stored-column', 'GENERATED ... STORED');
  else if (defaultValue) {
    const volatility = volatilityOf(defaultValue.raw_expr);
    if (volatility === 'volatile') rewrite('volatile-default', 'volatile DEFAULT');
    else if (volatility === 'unknown') rewrite('unknown-default', 'DEFAULT');
    else ops.push({ op: 'rewrite', table, kind: 'domain', what: type.base, column, type, offset });
  } else ops.push({ op: 'rewrite', table, kind: 'domain', what: type.base, column, type, offset });

  for (const c of constraints) {
    const kind = Object.hasOwn(CONSTRAINT_KINDS, String(c.contype)) ? CONSTRAINT_KINDS[c.contype as keyof typeof CONSTRAINT_KINDS] : undefined;
    if (kind === undefined || kind === 'not_null') continue;
    const keyword = { foreign: 'REFERENCES', check: 'CHECK', unique: 'UNIQUE', primary: 'PRIMARY', exclude: 'EXCLUDE' }[kind];
    const definition = rangeAfter(ctx, clause, keyword, false, /^(NOT|NULL|UNIQUE|PRIMARY|CHECK|REFERENCES|CONSTRAINT|GENERATED|COLLATE|DEFAULT)$/);
    if (kind === 'foreign') ctx.stmt.locks.push({ table: relName(c.pktable), lock: 'SHARE ROW EXCLUSIVE', what: 'ADD COLUMN ... REFERENCES' });
    ops.push({
      op: 'add_constraint',
      table,
      kind,
      columns: [column],
      inlineColumn: column,
      // Without a default every value is NULL, so PostgreSQL does not check the foreign key.
      notValid: kind === 'foreign' && !defaultValue,
      offset,
      ...(definition ? { definition } : {}),
      ...(kind === 'foreign' ? { references: relName(c.pktable), cascades: [c.fk_del_action, c.fk_upd_action].some((a) => /^[cnd]$/.test(String(a))) } : {}),
      ...(typeof c.conname === 'string' ? { name: c.conname } : {}),
    });
  }
}

function volatilityOf(expr: unknown): 'fixed' | 'unknown' | 'volatile' {
  let result: 'fixed' | 'unknown' | 'volatile' = 'fixed';
  walk(expr, (n) => {
    if (!isNode(n.FuncCall)) return;
    const names = strings(n.FuncCall.funcname);
    const fn = names.at(-1) ?? '';
    if (VOLATILE_FUNCTIONS.has(fn)) result = 'volatile';
    else if (result === 'fixed' && !FIXED_FUNCTIONS.has(fn)) result = 'unknown';
  });
  return result;
}

function mentionsColumn(expr: unknown): boolean {
  let found = false;
  walk(expr, (n) => {
    if (isNode(n.ColumnRef)) found = true;
  });
  return found;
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
        bounded: boundedColumns(dml.whereClause),
        ...allWhereSet(dml.whereClause, relName(dml.relation)),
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
  // The system catalog is small, and nobody can add an index to it.
  if (!readsOnlyCatalog(n.fromClause)) collectPredicates(n.whereClause, ctx);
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

function readsOnlyCatalog(from: unknown): boolean {
  const names: string[] = [];
  walk(from, (n) => {
    if (isNode(n.RangeVar)) names.push(relName(n.RangeVar));
    else if (isNode(n.RangeSubselect) || isNode(n.RangeFunction)) names.push('');
  });
  return names.length > 0 && names.every((name) => CATALOG.test(name));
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

/** Columns that the whole condition limits to constants: id = 5, id IN (1, 2), id BETWEEN 1 AND 1000. */
function boundedColumns(where: unknown): string[] {
  const found: string[] = [];
  const isConstant = (n: unknown): boolean => isNode(n) && Boolean(n.A_Const ?? n.ParamRef);
  walk(where, (n) => {
    if (isNode(n.BoolExpr)) return n.BoolExpr.boolop === 'AND_EXPR';
    const e = n.A_Expr;
    if (!isNode(e)) return !isNode(n.SubLink);
    const column = isNode(e.lexpr) && isNode(e.lexpr.ColumnRef) ? strings(e.lexpr.ColumnRef.fields).at(-1) : undefined;
    const right = isNode(e.rexpr) && isNode(e.rexpr.List) && Array.isArray(e.rexpr.List.items) ? e.rexpr.List.items : [e.rexpr];
    const limits = e.kind === 'AEXPR_BETWEEN' || ((e.kind === 'AEXPR_OP' || e.kind === 'AEXPR_IN') && strings(e.name)[0] === '=');
    if (column !== undefined && limits && right.every(isConstant)) found.push(column);
    return false;
  });
  return found;
}

/** id IS NOT NULL, id > 0, or id IN (SELECT id FROM the same table) */
function allWhereSet(where: unknown, table: string): { allWhereSet?: string } {
  if (!isNode(where)) return {};
  const columnOf = (n: unknown): string | undefined => (isNode(n) && isNode(n.ColumnRef) ? strings(n.ColumnRef.fields).at(-1) : undefined);
  const { NullTest: test, SubLink: link, A_Expr: e } = where;
  let column: string | undefined;
  if (isNode(test) && test.nulltesttype === 'IS_NOT_NULL') column = columnOf(test.arg);
  else if (isNode(link) && link.subLinkType === 'ANY_SUBLINK' && isNode(link.subselect) && isNode(link.subselect.SelectStmt)) {
    const { fromClause: from, whereClause, limitCount, havingClause } = link.subselect.SelectStmt;
    const source = Array.isArray(from) && from.length === 1 && isNode(from[0]) ? from[0].RangeVar : undefined;
    if (isNode(source) && relName(source) === table && !whereClause && !limitCount && !havingClause) column = columnOf(link.testexpr);
  } else if (isNode(e) && e.kind === 'AEXPR_OP') {
    const operator = strings(e.name)[0];
    const limit = numeric(e.rexpr);
    if (limit !== undefined && (operator === '>' ? limit <= 0 : operator === '>=' && limit <= 1)) column = columnOf(e.lexpr);
  }
  return column === undefined ? {} : { allWhereSet: column };
}

function whereState(where: unknown): 'missing' | 'constant' | 'present' {
  if (!where) return 'missing';
  if (isAlwaysTrue(where)) return 'constant';
  let dynamic = false;
  walk(where, (n) => {
    for (const key of ['ColumnRef', 'ParamRef', 'FuncCall', 'SubLink', 'CurrentOfExpr', 'SQLValueFunction']) {
      if (key in n) dynamic = true;
    }
    return !dynamic;
  });
  return dynamic ? 'present' : 'constant';
}

/** Conditions such as id = id, or x = 1 OR 1 = 1. Anything else is taken as selective. */
function isAlwaysTrue(node: unknown, depth = 0): boolean {
  if (!isNode(node) || depth > 50) return false;
  if (isNode(node.A_Const)) return isNode(node.A_Const.boolval) && node.A_Const.boolval.boolval === true;
  if (isNode(node.BoolExpr) && Array.isArray(node.BoolExpr.args)) {
    const { boolop, args } = node.BoolExpr;
    if (boolop === 'OR_EXPR') return (args as unknown[]).some((a) => isAlwaysTrue(a, depth + 1));
    return boolop === 'AND_EXPR' && (args as unknown[]).every((a) => isAlwaysTrue(a, depth + 1));
  }
  const link = node.SubLink;
  if (isNode(link) && link.subLinkType === 'EXISTS_SUBLINK' && isNode(link.subselect) && isNode(link.subselect.SelectStmt)) {
    const inner = link.subselect.SelectStmt;
    return inner.op === 'SETOP_NONE' && !inner.fromClause && !inner.whereClause && !inner.limitCount && !inner.limitOffset && !inner.havingClause;
  }
  const e = node.A_Expr;
  if (!isNode(e) || !/^AEXPR_(OP|LIKE|NOT_DISTINCT)$/.test(String(e.kind)) || !/^(=|<=|>=|~~)$/.test(strings(e.name)[0] ?? '')) return false;
  const shape = (n: unknown): string | undefined => {
    if (!isNode(n) || !(isNode(n.ColumnRef) || isNode(n.A_Const))) return undefined;
    return JSON.stringify(n, (key, value: unknown) => (key === 'location' ? undefined : value));
  };
  const left = shape(e.lexpr);
  return left !== undefined && left === shape(e.rexpr);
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

  const analyze = (expr: AstNode, line: number): void => {
    const query = typeof expr.query === 'string' ? expr.query : undefined;
    if (query === undefined) return;
    const from = lineStart(line);
    const found = bodyStart < 0 ? -1 : text.indexOf(query, from);
    const inner = ctx.base + (found >= 0 ? found : from);
    const add = (code: string, isStatement: boolean): void => {
      try {
        const sub = adapt(code, inner, depth + 1);
        for (const list of ['session', 'unanalyzed', 'unchecked'] as const) (ctx.stmt[list] as unknown[]).push(...sub[list]);
        if (!isStatement) return;
        for (const list of ['ops', 'facts', 'locks', 'noTransaction', 'long'] as const) (ctx.stmt[list] as unknown[]).push(...sub[list]);
      } catch (e) {
        unsupported(e instanceof SqlParseError ? e.reason : 'This statement could not be parsed.', inner);
      }
    };
    // 0: a statement, 2: an expression, 3 and up: target := expression
    if (expr.parseMode === undefined || expr.parseMode === 0) return add(query, true);
    if (expr.parseMode === 2) return add(`SELECT ${query}`, false);
    const [, target = '', value] = /^([^=]*?):?=([^]*)$/.exec(query) ?? [];
    if (value === undefined || target.includes('(')) return unsupported('This assignment cannot be analyzed.', inner);
    add(`SELECT ${value}`, false);
  };

  // Every expression of the block can call a function, whatever kind of statement holds it.
  const visit = (node: unknown, line: number): void => {
    if (Array.isArray(node)) return node.forEach((n) => visit(n, line));
    if (!isNode(node)) return;
    const at = typeof node.lineno === 'number' ? node.lineno : line;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'PLpgSQL_expr' && isNode(value)) analyze(value, at);
      else if (/^PLpgSQL_stmt_dyn(execute|fors)$/.test(key) || key === 'dynquery') {
        unsupported('Dynamic SQL (EXECUTE) cannot be analyzed statically.', ctx.base + lineStart(isNode(value) && typeof value.lineno === 'number' ? value.lineno : at));
        if (isNode(value)) visit(value.body, at);
      } else if (typeof value === 'object') visit(value, at);
    }
  };
  visit(parsed, 1);
}
