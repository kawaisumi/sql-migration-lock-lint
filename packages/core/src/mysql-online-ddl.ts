import type { ColumnType, DdlOp, MysqlDdlClass } from './types.js';
import type { SchemaHistory } from './history.js';
import { atLeast, type Version } from './version.js';

/*
 * What InnoDB can do for each ALTER TABLE action. Every row here is checked
 * against real servers by verify/mysql.mjs, so change that file together with
 * this one.
 */

const COST: Record<MysqlDdlClass, number> = {
  metadata: 0,
  instant: 1,
  online: 2,
  'online-rebuild': 3,
  unknown: 4,
  shared: 5,
  copy: 6,
};

export function classifyMysqlOp(op: DdlOp, v: Version, history: SchemaHistory): MysqlDdlClass {
  switch (op.op) {
    case 'add_column':
      if (op.generated === 'STORED') return 'copy';
      if (op.autoIncrement) return 'shared';
      if (op.generated === 'VIRTUAL' && !op.position) return atLeast(v, 8, 0, 12) ? 'instant' : 'online';
      if (op.position) return atLeast(v, 8, 0, 29) ? 'instant' : 'online-rebuild';
      return atLeast(v, 8, 0, 12) ? 'instant' : 'online-rebuild';
    case 'drop_column':
      return atLeast(v, 8, 0, 29) ? 'instant' : 'online-rebuild';
    case 'change_type': {
      const charset = op.type.charset ?? history.tableCharset(op.table);
      const to = charset ? { ...op.type, charset } : op.type;
      const from = history.columnType(op.table, op.column);
      let cls = classifyTypeChange(from, to);
      if (cls === 'instant' && !atLeast(v, 8, 0, 12)) cls = 'online';
      const nullability = Boolean(from?.notNull) !== Boolean(to.notNull);
      if (nullability && COST[cls] < COST['online-rebuild']) cls = 'online-rebuild';
      return op.position && COST[cls] < COST['online-rebuild'] ? 'online-rebuild' : cls;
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
