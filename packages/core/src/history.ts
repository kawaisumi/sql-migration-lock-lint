import type { ColumnPlace, ColumnType, DdlOp, Dialect, IndexDef } from './types.js';

export interface TableInfo {
  /** Undefined when the table was created without a column list. */
  columns: Map<string, ColumnType> | undefined;
  indexes: IndexDef[];
  charset?: string;
  compressed?: boolean;
  /** Statements that added or dropped a column with ALGORITHM=INSTANT. */
  rowVersions: number;
}

/** Of an InnoDB table. */
export const MAX_COLUMNS = 1017;

/** Without a position a column that is not in the list goes to its end, and another one stays where it is. */
export function moveColumn(order: string[], column: string, { position, after }: ColumnPlace): string[] {
  if (!position) return order.includes(column) ? order : [...order, column];
  const rest = order.filter((c) => c !== column);
  const at = position === 'FIRST' ? 0 : rest.indexOf((after ?? '').toLowerCase()) + 1;
  // AFTER a column that is not known: at the start, where it is before everything else.
  return [...rest.slice(0, at), column, ...rest.slice(at)];
}

const TEMP_SCHEMA = 'pg_temp';

/** Operations after which every index that this run created is still there under its name, or that handle it below. */
const KEEPS_INDEXES = new Set<DdlOp['op']>(['create_table', 'create_index', 'rename_index', 'drop_index', 'create_sequence', 'create_domain', 'add_column', 'set_not_null', 'validate_constraint', 'reindex']);

/** Matches no name that a file can contain. */
export const UNKNOWN_SCHEMA = '\0unknown';

/**
 * What earlier statements of the same run establish about the schema. Lets rules
 * decide precisely (for example varchar(50) to varchar(100)) instead of assuming
 * the worst. Anything not seen stays unknown.
 *
 * Names are resolved against the current schema first: "users" after USE scratch
 * and "users" after USE prod are different tables.
 */
export class SchemaHistory {
  private readonly tables = new Map<string, TableInfo>();
  /** table.constraint -> column that the constraint proves to be not null. */
  private readonly notNullChecks = new Map<string, string>();
  private readonly provenNotNull = new Map<string, string>();
  private readonly expressionIndexes = new Set<string>();
  /** Indexes that this run created. ALTER INDEX also accepts the name of a table. */
  private readonly indexNames = new Set<string>();
  private readonly domains = new Map<string, boolean>();

  private dialect: Dialect = 'mysql';
  private schema: string | undefined;
  private unknownSchemas = 0;
  private temporary = new Set<string>();

  /** A new file is a new session: the default schema is back, temporary tables are gone. */
  startFile(dialect: Dialect): void {
    this.dialect = dialect;
    this.schema = undefined;
    this.temporary = new Set();
  }

  useSchema(name: string | undefined): void {
    // Two unknown schemas are never taken for the same one.
    this.schema = name === UNKNOWN_SCHEMA ? `${name}${++this.unknownSchemas}` : name;
  }

  /** MySQL ignores the case of column names. In PostgreSQL the parser has already folded what is not quoted. */
  key(column: string): string {
    return this.dialect === 'mysql' ? column.toLowerCase() : column;
  }

  resolve(name: string): string {
    const dot = name.indexOf('.');
    if (dot === -1) {
      if (this.temporary.has(name)) return `${TEMP_SCHEMA}.${name}`;
      return this.schema === undefined ? name : `${this.schema}.${name}`;
    }
    return this.dialect === 'postgres' && name.startsWith('public.') ? name.slice(7) : name;
  }

  table(name: string): TableInfo | undefined {
    return this.tables.get(this.resolve(name));
  }

  columnType(table: string, column: string): ColumnType | undefined {
    const info = this.table(table);
    const type = info?.columns?.get(this.key(column));
    if (!type || type.charset || !info?.charset) return type;
    return { ...type, charset: info.charset };
  }

  /** Undefined when the definition of the table was not seen. */
  isPrimaryKey(table: string, column: string): boolean | undefined {
    const info = this.table(table);
    if (!info?.columns?.has(this.key(column))) return undefined;
    return this.indexesOn(table, column).some((i) => i.kind === 'primary');
  }

  indexesOn(table: string, column: string): IndexDef[] {
    return this.table(table)?.indexes.filter((i) => i.columns.includes(this.key(column))) ?? [];
  }

  isProvenNotNull(table: string, column: string): boolean {
    const prefix = `${this.resolve(table)}\0`;
    return [...this.provenNotNull].some(([key, col]) => key.startsWith(prefix) && col === column);
  }

  hasExpressionIndex(fn: string, column: string): boolean {
    return this.expressionIndexes.has(`${fn}(${column})`.toLowerCase());
  }

  /** A CHECK that this run added only to prove NOT NULL. */
  isHelperCheck(table: string, name: string): boolean {
    return this.notNullChecks.has(`${this.resolve(table)}\0${name}`);
  }

  isKnownIndex(name: string): boolean {
    return this.indexNames.has(this.resolve(name));
  }

  isConstrainedDomain(name: string): boolean {
    return this.domains.get(this.resolve(name)) ?? false;
  }

  countRowVersion(table: string): void {
    const info = this.table(table);
    if (info) info.rowVersions++;
  }

  /** DISCARD TEMP */
  dropTemporary(): void {
    this.temporary.clear();
  }

  /** After a rollback nothing that was recorded can be trusted. */
  clear(): void {
    for (const map of [this.tables, this.notNullChecks, this.provenNotNull, this.domains]) map.clear();
    this.expressionIndexes.clear();
    this.indexNames.clear();
    this.temporary.clear();
  }

  apply(op: DdlOp): void {
    // Anything else can take an index along, and then its name can reach a table.
    if (!KEEPS_INDEXES.has(op.op)) this.indexNames.clear();
    switch (op.op) {
      case 'create_table': {
        if (op.temporary && !op.table.includes('.')) this.temporary.add(op.table);
        const key = this.resolve(op.table);
        if (op.ifNotExists && this.tables.has(key)) break;
        this.tables.set(key, {
          columns: op.columns && new Map(op.columns),
          indexes: [...(op.indexes ?? [])],
          rowVersions: 0,
          ...(op.charset ? { charset: op.charset } : {}),
          ...(op.compressed ? { compressed: true } : {}),
        });
        break;
      }
      case 'create_domain':
        this.domains.set(this.resolve(op.name), op.constrained);
        break;
      case 'drop_table':
        for (const t of op.tables) {
          this.forget(this.resolve(t));
          this.temporary.delete(t);
        }
        break;
      case 'drop_data':
        // Whatever was in it is gone.
        if (op.name !== undefined) for (const key of [...this.tables.keys()]) if (key.startsWith(`${op.name}.`)) this.forget(key);
        break;
      case 'rename_table': {
        const from = this.resolve(op.from);
        const to = this.resolve(op.to);
        const info = this.tables.get(from);
        this.forget(from);
        this.forget(to);
        if (info) this.tables.set(to, info);
        break;
      }
      case 'add_column':
        if (op.ifNotExists && this.table(op.table)?.columns?.has(this.key(op.column))) break;
        if (op.type) {
          const info = this.table(op.table);
          info?.columns?.set(this.key(op.column), op.type);
          if (info) this.place(info, op.column, op);
        }
        break;
      case 'drop_column': {
        const info = this.table(op.table);
        const column = this.key(op.column);
        info?.columns?.delete(column);
        for (const index of info?.indexes ?? []) index.columns = index.columns.filter((c) => c !== column);
        if (info) info.indexes = info.indexes.filter((i) => i.columns.length > 0 || i.functional);
        this.dropProofs(this.resolve(op.table), op.column);
        break;
      }
      case 'rename_column':
        this.renameColumn(op.table, op.column, op.to);
        break;
      case 'change_type': {
        const columns = this.table(op.table)?.columns;
        const previous = columns?.get(this.key(op.column));
        // PostgreSQL changes the type only. MySQL restates the whole definition.
        const type =
          this.dialect === 'postgres' && previous
            ? { ...previous, base: op.type.base, args: op.type.args }
            : op.type;
        if (op.newName !== undefined) this.renameColumn(op.table, op.column, op.newName);
        columns?.set(this.key(op.newName ?? op.column), type);
        const info = this.table(op.table);
        if (info && op.position) this.place(info, op.newName ?? op.column, op);
        break;
      }
      case 'convert_charset':
        // Text columns now have the new charset, and widening may have changed their type.
        this.tables.delete(this.resolve(op.table));
        break;
      case 'set_not_null': {
        const type = this.table(op.table)?.columns?.get(this.key(op.column));
        if (type) type.notNull = true;
        break;
      }
      case 'add_constraint': {
        // A CHECK that is valid from the start also proves it, but its own scan already ran under the lock.
        if (op.name && op.provesNotNull && op.notValid && !op.maybeOld) {
          this.notNullChecks.set(`${this.resolve(op.table)}\0${op.name}`, op.provesNotNull);
        }
        if (op.kind === 'primary' || op.kind === 'unique') {
          const info = this.table(op.table);
          const columns = op.columns.map((c) => this.key(c));
          // USING INDEX names no columns, so the key can no longer be told.
          if (op.usingIndex && info) info.columns = undefined;
          else info?.indexes.push({ kind: op.kind, columns, ...(op.name ? { name: op.name } : {}) });
        }
        break;
      }
      case 'validate_constraint': {
        const key = `${this.resolve(op.table)}\0${op.name}`;
        const column = this.notNullChecks.get(key);
        if (column) this.provenNotNull.set(key, column);
        break;
      }
      case 'rename_constraint':
        // Its new name may be one that is recorded for another constraint.
        this.dropProofs(this.resolve(op.table));
        break;
      case 'drop_constraint': {
        const key = `${this.resolve(op.table)}\0${op.name}`;
        this.notNullChecks.delete(key);
        this.provenNotNull.delete(key);
        const info = this.table(op.table);
        if (info) info.indexes = info.indexes.filter((i) => i.name !== op.name);
        break;
      }
      case 'create_index':
        if (op.name !== undefined && !op.ifNotExists) this.indexNames.add(this.indexKey(op.table, op.name));
        for (const e of op.expressions) this.expressionIndexes.add(e.toLowerCase());
        if (op.index) this.table(op.table)?.indexes.push({ ...op.index, columns: [...op.index.columns] });
        break;
      case 'rename_index':
        if (this.indexNames.delete(this.resolve(op.from))) this.indexNames.add(this.resolve(op.to));
        break;
      case 'drop_index':
        for (const n of op.names) this.indexNames.delete(this.resolve(n));
        for (const info of this.tables.values()) {
          info.indexes = info.indexes.filter((i) => i.name === undefined || !op.names.some((n) => n.split('.').at(-1) === i.name));
        }
        break;
      default:
        break;
    }
  }

  /** MySQL actions that carry their table in the statement. */
  applyMysql(table: string, op: Extract<DdlOp, { op: 'mysql_other' }>): void {
    const info = this.table(table);
    if (!info) return;
    if (op.compressed !== undefined) info.compressed = op.compressed;
    if (op.index) info.indexes.push({ ...op.index, columns: [...op.index.columns] });
    if (op.dropsIndex !== undefined) {
      const name = op.dropsIndex.toLowerCase();
      info.indexes = info.indexes.filter((i) => (name === 'primary' ? i.kind !== 'primary' : i.name?.toLowerCase() !== name));
    }
  }

  private renameColumn(table: string, column: string, to: string): void {
    const info = this.table(table);
    const from = this.key(column);
    // Keeps its place, because the order of the columns matters next to virtual ones.
    if (info?.columns?.has(from)) info.columns = new Map([...info.columns].map(([name, type]) => [name === from ? this.key(to) : name, type]));
    for (const index of info?.indexes ?? []) index.columns = index.columns.map((c) => (c === from ? this.key(to) : c));
    this.dropProofs(this.resolve(table), column);
  }

  /** An index is always in the schema of its table. */
  private indexKey(table: string, name: string): string {
    const key = this.resolve(table);
    const dot = key.indexOf('.');
    return dot === -1 ? name : `${key.slice(0, dot)}.${name}`;
  }

  private place(info: TableInfo, column: string, place: ColumnPlace): void {
    const { columns } = info;
    if (!columns || !place.position || columns.size > MAX_COLUMNS) return;
    info.columns = new Map(moveColumn([...columns.keys()], this.key(column), place).map((name) => [name, columns.get(name)!]));
  }

  private forget(key: string): void {
    this.tables.delete(key);
    this.dropProofs(key);
  }

  private dropProofs(key: string, column?: string): void {
    for (const map of [this.notNullChecks, this.provenNotNull]) {
      for (const [entry, col] of map) {
        if (entry.startsWith(`${key}\0`) && (column === undefined || col === column)) map.delete(entry);
      }
    }
  }
}
