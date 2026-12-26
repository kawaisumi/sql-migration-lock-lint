import type { ColumnType, DdlOp } from './types.js';

interface TableInfo {
  columns: Map<string, ColumnType>;
  charset?: string;
}

/**
 * What earlier statements of the same run establish about the schema. Lets rules
 * decide precisely (for example varchar(50) to varchar(100)) instead of assuming
 * the worst. Anything not seen stays unknown.
 */
export class SchemaHistory {
  private readonly tables = new Map<string, TableInfo>();
  /** table.constraint -> column that the constraint proves to be not null. */
  private readonly notNullChecks = new Map<string, string>();
  private readonly provenNotNull = new Map<string, string>();
  private readonly expressionIndexes = new Set<string>();

  columnType(table: string, column: string): ColumnType | undefined {
    const info = this.tables.get(table);
    const type = info?.columns.get(column.toLowerCase());
    if (!type || type.charset || !info?.charset) return type;
    return { ...type, charset: info.charset };
  }

  tableCharset(table: string): string | undefined {
    return this.tables.get(table)?.charset;
  }

  isProvenNotNull(table: string, column: string): boolean {
    return [...this.provenNotNull].some(([key, col]) => key.startsWith(`${table}\0`) && col === column);
  }

  hasExpressionIndex(fn: string, column: string): boolean {
    return this.expressionIndexes.has(`${fn}(${column})`.toLowerCase());
  }

  apply(op: DdlOp): void {
    switch (op.op) {
      case 'create_table':
        if (!(op.ifNotExists && this.tables.has(op.table))) {
          this.tables.set(op.table, { columns: new Map(op.columns), ...(op.charset ? { charset: op.charset } : {}) });
        }
        break;
      case 'drop_table':
        for (const t of op.tables) this.forget(t);
        break;
      case 'rename_table': {
        const info = this.tables.get(op.from);
        this.forget(op.from);
        this.forget(op.to);
        if (info) this.tables.set(op.to, info);
        break;
      }
      case 'add_column':
        if (op.type) this.tables.get(op.table)?.columns.set(op.column.toLowerCase(), op.type);
        break;
      case 'drop_column':
        this.tables.get(op.table)?.columns.delete(op.column.toLowerCase());
        this.dropProofs(op.table, op.column);
        break;
      case 'rename_column': {
        const columns = this.tables.get(op.table)?.columns;
        const type = columns?.get(op.column.toLowerCase());
        columns?.delete(op.column.toLowerCase());
        if (type) columns?.set(op.to.toLowerCase(), type);
        this.dropProofs(op.table, op.column);
        break;
      }
      case 'change_type': {
        const columns = this.tables.get(op.table)?.columns;
        columns?.delete(op.column.toLowerCase());
        columns?.set((op.newName ?? op.column).toLowerCase(), op.type);
        break;
      }
      case 'convert_charset': {
        // Text columns now have the new charset, and widening may have changed their type.
        this.tables.delete(op.table);
        break;
      }
      case 'add_constraint':
        // A CHECK that is valid from the start also proves it, but its own scan already ran under the lock.
        if (op.name && op.provesNotNull && op.notValid) {
          this.notNullChecks.set(`${op.table}\0${op.name}`, op.provesNotNull);
        }
        break;
      case 'validate_constraint': {
        const key = `${op.table}\0${op.name}`;
        const column = this.notNullChecks.get(key);
        if (column) this.provenNotNull.set(key, column);
        break;
      }
      case 'drop_constraint':
        this.notNullChecks.delete(`${op.table}\0${op.name}`);
        this.provenNotNull.delete(`${op.table}\0${op.name}`);
        break;
      case 'create_index':
        for (const e of op.expressions) this.expressionIndexes.add(e.toLowerCase());
        break;
      default:
        break;
    }
  }

  private forget(table: string): void {
    this.tables.delete(table);
    this.dropProofs(table);
  }

  private dropProofs(table: string, column?: string): void {
    for (const map of [this.notNullChecks, this.provenNotNull]) {
      for (const [key, col] of map) {
        if (key.startsWith(`${table}\0`) && (column === undefined || col === column)) map.delete(key);
      }
    }
  }
}
