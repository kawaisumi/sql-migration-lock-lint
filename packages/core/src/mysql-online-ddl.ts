import type { ColumnType, DdlOp, MysqlDdlClass } from './types.js';
import { MAX_COLUMNS, moveColumn, type SchemaHistory, type TableInfo } from './history.js';
import { atLeast, type Version } from './version.js';

/*
 * What InnoDB can do for each ALTER TABLE action. Every row here is checked
 * against real servers by verify/mysql.mjs, so change that file together with
 * this one.
 */

const COST: Record<MysqlDdlClass, number> = {
  metadata: 0,
  instant: 1,
  'metadata-inplace': 2,
  online: 3,
  'online-rebuild': 4,
  unknown: 5,
  shared: 6,
  copy: 7,
};

/** Row versions that INSTANT ADD / DROP COLUMN may leave behind before MySQL wants a rebuild. */
export function rowVersionLimit(v: Version): number | undefined {
  if (!atLeast(v, 8, 0, 29)) return undefined;
  return atLeast(v, 9, 1) ? 255 : 64;
}

/**
 * One class per action, taking into account what the table and the other
 * actions look like. algorithm is the one the statement asks for: INPLACE is
 * refused for some changes that work with INSTANT.
 */
export function classifyMysqlOps(ops: DdlOp[], table: string, v: Version, history: SchemaHistory, algorithm?: string): MysqlDdlClass[] {
  const info = history.table(table);
  const dropped = new Set(ops.flatMap((op) => (op.op === 'mysql_other' && op.dropsIndex ? [op.dropsIndex.toLowerCase()] : [])));
  const fulltext = info?.indexes.some((i) => i.kind === 'fulltext' && !dropped.has(i.name?.toLowerCase() ?? '')) ?? false;
  const isFulltext = (column: string): boolean => history.indexesOn(table, column).some((i) => i.kind === 'fulltext');
  const classes = ops.map((op) => {
    const cls = classifyMysqlOp(op, v, history);
    if (!movesRows(op, cls, info)) return cls;
    const limit = rowVersionLimit(v);
    const full = limit !== undefined && (info?.rowVersions ?? 0) >= limit;
    return cls === 'instant' && (info?.compressed || full) ? 'online-rebuild' : cls;
  });

  // One action that needs INPLACE takes ALGORITHM=INSTANT away from all of them.
  const inplace = algorithm === 'INPLACE' || classes.some((c) => c !== 'metadata' && c !== 'instant');
  const added = new Set(ops.flatMap((op) => (op.op === 'add_column' && op.type?.generated === 'VIRTUAL' ? [op.column.toLowerCase()] : [])));
  const virtual = ops.some(
    (op) =>
      (op.op === 'add_column' && op.type?.generated === 'VIRTUAL') ||
      isVirtualDrop(op, info),
  );
  // A functional index is a hidden virtual column. From 8.4.9 and 9.7 on, one that stays as it is no longer matters.
  const relaxed = atLeast(v, 9, 7) || (v[0] === 8 && atLeast(v, 8, 4, 9));
  const functional =
    (info?.indexes.some((i) => i.functional && (!relaxed || dropped.has(i.name?.toLowerCase() ?? ''))) ?? false) || ops.some((op) => op.op === 'mysql_other' && op.index?.functional);
  // The same holds when a virtual column that stays gets other columns in front of it.
  const shifts = !relaxed && shiftsVirtualColumn(ops, info);
  const dropsVirtual = ops.some((op) => isVirtualDrop(op, info));
  const moves = ops.map((op, i) => movesRows(op, classes[i]!, info));
  return classes.map((cls, i) => {
    const op = ops[i]!;
    let out: MysqlDdlClass = cls;
    if (moves[i] && cls === 'instant' && inplace) out = 'online-rebuild';
    // Neither can be combined with a rebuild that adds or drops a stored column.
    if ((virtual || functional || shifts) && moves[i] && out === 'online-rebuild') return 'copy';
    if (shifts && op.op === 'change_type' && op.position && out === 'online-rebuild') return 'copy';
    // Not even INSTANT takes these two together.
    if (dropsVirtual && op.op === 'add_column' && op.type?.generated !== 'VIRTUAL') return 'copy';
    if (op.op === 'mysql_other' && op.index?.columns.some((c) => added.has(c)) && out === 'online') return 'shared';
    // InnoDB cannot rebuild a table with a FULLTEXT index in place, and not add columns to it instantly.
    if (fulltext) {
      if (out === 'online-rebuild' || moves[i]) return 'copy';
      if (op.op === 'change_type' && out === 'online' && !atLeast(v, 8, 0, 12) && isFulltext(op.column)) return 'shared';
    }
    return out;
  });
}

const isVirtualDrop = (op: DdlOp, info: TableInfo | undefined): boolean =>
  op.op === 'drop_column' && info?.columns?.get(op.column.toLowerCase())?.generated === 'VIRTUAL';

/** True when a virtual column that stays has another place among the columns afterwards. */
function shiftsVirtualColumn(ops: DdlOp[], info: TableInfo | undefined): boolean {
  const columns = info?.columns;
  if (!columns) return false;
  // InnoDB has at most 1017 columns, so more is no real table, and not worth the time.
  if (columns.size + ops.length > 4 * MAX_COLUMNS) return true;
  const before = [...columns.keys()];
  let after = before;
  for (const op of ops) {
    if (op.op === 'add_column') after = moveColumn(after, op.column.toLowerCase(), op);
    else if (op.op === 'drop_column') after = after.filter((c) => c !== op.column.toLowerCase());
    else if (op.op === 'change_type' && op.position) after = moveColumn(after, op.column.toLowerCase(), op);
  }
  // The server compares the place of the virtual column only, not which columns are in front of it.
  return before.some((c, i) => columns.get(c)!.generated === 'VIRTUAL' && after.includes(c) && after.indexOf(c) !== i);
}

/** ADD or DROP of a column that is stored in the row. */
function movesRows(op: DdlOp, cls: MysqlDdlClass, info: TableInfo | undefined): boolean {
  if (cls === 'copy' || cls === 'shared') return false;
  if (op.op === 'add_column') return op.type?.generated !== 'VIRTUAL';
  return op.op === 'drop_column' && info?.columns?.get(op.column.toLowerCase())?.generated !== 'VIRTUAL';
}

/**
 * MySQL fills a required column without DEFAULT with 0 or ''. These types have no
 * such value: dates would get '0000-00-00', which strict mode refuses. So the
 * statement is never INSTANT, and fails as soon as the table has a row.
 */
export function hasNoImplicitDefault(type: ColumnType | undefined): boolean {
  if (!type?.notNull || type.hasDefault || type.generated) return false;
  return /^(date|datetime|geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection|geomcollection)$/.test(type.base);
}

export function classifyMysqlOp(op: DdlOp, v: Version, history: SchemaHistory): MysqlDdlClass {
  const instantFrom = (patch: number): MysqlDdlClass => (atLeast(v, 8, 0, patch) ? 'instant' : 'online-rebuild');
  switch (op.op) {
    case 'add_column':
      if (op.type?.generated === 'STORED' || op.expressionDefault) return 'copy';
      if (op.type?.autoIncrement) return 'shared';
      if (op.type?.generated === 'VIRTUAL') {
        if (op.position) return 'copy';
        return atLeast(v, 8, 0, 12) ? 'instant' : 'online';
      }
      if (hasNoImplicitDefault(op.type)) return 'online-rebuild';
      return instantFrom(op.position ? 29 : 12);
    case 'drop_column': {
      if (history.columnType(op.table, op.column)?.generated === 'VIRTUAL') return atLeast(v, 8, 0, 12) && history.indexesOn(op.table, op.column).length === 0 ? 'instant' : 'online';
      const functional = history.table(op.table)?.indexes.some((i) => i.functional);
      if (functional && !atLeast(v, 8, 0, 29)) return 'copy';
      return history.indexesOn(op.table, op.column).length > 0 ? 'online-rebuild' : instantFrom(29);
    }
    case 'rename_column':
      return atLeast(v, 8, 0, 28) ? 'metadata' : 'metadata-inplace';
    case 'change_type': {
      const charset = op.type.charset ?? history.table(op.table)?.charset;
      const to = charset ? { ...op.type, charset } : op.type;
      const from = history.columnType(op.table, op.column);
      if (to.generated === 'STORED') return 'copy';
      let cls = classifyTypeChange(from, to);
      // Whether the expression changed is not compared.
      if (to.generated === 'VIRTUAL') return cls === 'instant' ? 'unknown' : cls;
      const renames = op.newName !== undefined && op.newName !== op.column;
      if (cls === 'instant' && !atLeast(v, 8, 0, renames ? 28 : 12)) cls = 'online';
      const rebuilds = Boolean(from?.notNull) !== Boolean(to.notNull) || op.position !== undefined;
      return rebuilds && COST[cls] < COST['online-rebuild'] ? 'online-rebuild' : cls;
    }
    case 'convert_charset':
      return 'copy';
    case 'mysql_other':
      return op.class;
    default:
      return 'metadata';
  }
}

export function worst(classes: MysqlDdlClass[]): MysqlDdlClass {
  return classes.reduce((a, b) => (COST[b] > COST[a] ? b : a), 'metadata');
}

export function blocksWrites(cls: MysqlDdlClass): boolean {
  return cls === 'copy' || cls === 'shared';
}
const BYTES: Record<string, number> = { utf8mb4: 4, utf8mb3: 3, utf8: 3, latin1: 1, ascii: 1, binary: 1 };
const canonicalCharset = (c: string): string => (c === 'utf8' ? 'utf8mb3' : c);

/** Compares the types only. A change of nullability on top rebuilds the table in place. */
export function classifyTypeChange(from: ColumnType | undefined, to: ColumnType): MysqlDdlClass {
  if (!from) return 'unknown';
  if (from.base !== to.base) return 'copy';
  if (Boolean(from.unsigned) !== Boolean(to.unsigned)) return 'copy';

  const isText = /^(char|varchar|(tiny|medium|long)?text|enum|set)$/.test(to.base);
  if (isText) {
    // A clause without a charset means the table default, which history may not know.
    if (from.charset && to.charset && canonicalCharset(from.charset) !== canonicalCharset(to.charset)) return 'copy';
    if (Boolean(from.charset) !== Boolean(to.charset) || from.collate !== to.collate) return 'unknown';
  }
  if (to.base === 'varchar') {
    const a = Number(from.args[0]);
    const b = Number(to.args[0]);
    if (b < a) return 'copy';
    if (b === a) return 'instant';
    // One length byte up to 255 bytes, two above.
    const bytes = to.charset ? BYTES[to.charset] : undefined;
    const crosses = (n: number): boolean => a * n <= 255 && b * n > 255;
    if (bytes !== undefined) return crosses(bytes) ? 'copy' : 'online';
    if (!crosses(4) && !crosses(3) && !crosses(1)) return 'online';
    return 'unknown';
  }
  if (to.base === 'enum' || to.base === 'set') {
    const appended = from.args.every((value, i) => to.args[i] === value);
    if (!appended) return 'copy';
    const size = (n: number): number => (to.base === 'enum' ? (n > 255 ? 2 : 1) : Math.min(8, Math.ceil(n / 8)));
    return size(from.args.length) === size(to.args.length) ? 'instant' : 'copy';
  }
  // Integer display width carries no storage meaning.
  if (/int$/.test(to.base)) return 'instant';
  return from.args.join() === to.args.join() ? 'instant' : 'copy';
}
