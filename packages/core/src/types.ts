export type Dialect = 'mysql' | 'postgres';
export type Severity = 'error' | 'warning' | 'info';
export type LintMode = 'migration' | 'query';

export type LockLevel =
  | 'NONE'
  | 'METADATA_ONLY'
  | 'ONLINE_REBUILD'
  | 'SHARED'
  | 'EXCLUSIVE'
  | 'SHARE'
  | 'SHARE ROW EXCLUSIVE'
  | 'ACCESS EXCLUSIVE'
  | 'ROW_LOCKS'
  | 'UNKNOWN';

export interface LockImpact {
  level: LockLevel;
  blocksReads: boolean;
  blocksWrites: boolean;
  /** true: always, false: never, 'possible': depends on state the SQL text does not show. */
  tableRewrite: boolean | 'possible';
  summary: string;
}

export interface SafeRewriteGuide {
  summary: string;
  /** Ordered, concrete instructions. */
  steps: string[];
  /**
   * SQL to use instead. String literals from the input are masked as '***',
   * because diagnostics end up in CI logs and in model context.
   */
  sql?: string;
}

export interface Diagnostic {
  ruleId: string;
  severity: Severity;
  message: string;
  reason: string;
  /** 1-based, in UTF-16 code units. */
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  lockImpact: LockImpact;
  safeRewriteGuide: SafeRewriteGuide;
}

export interface LintResult {
  dialect: Dialect;
  /** Version the rules were evaluated against. */
  version: string;
  statements: number;
  diagnostics: Diagnostic[];
}

export type RuleSetting = 'off' | Severity | [Severity, Record<string, unknown>];

export interface LintOptions {
  dialect: Dialect;
  version?: string;
  mode?: LintMode;
  rules?: Record<string, RuleSetting>;
  /** Share one instance across the ordered files of a migration directory. */
  history?: import('./history.js').SchemaHistory;
}

/** Position of an ADD / MODIFY column clause. */
export type ColumnPosition = 'FIRST' | 'AFTER';

export interface ColumnType {
  /** Lower-case base type, for example varchar. */
  base: string;
  args: string[];
  unsigned?: boolean;
  charset?: string;
  collate?: string;
  /** Only tracked for MySQL, where MODIFY restates it. */
  notNull?: boolean;
}

export type MysqlDdlClass =
  | 'metadata'
  | 'instant'
  | 'online'
  | 'online-rebuild'
  | 'shared'
  | 'copy'
  | 'unknown';

export type PgLock = 'ACCESS EXCLUSIVE' | 'SHARE ROW EXCLUSIVE' | 'SHARE UPDATE EXCLUSIVE' | 'SHARE';

interface OpBase {
  /** Offset of the clause in the source file. */
  offset: number;
}

export type DdlOp = OpBase &
  (
    | { op: 'create_table'; table: string; ifNotExists: boolean; columns: Map<string, ColumnType>; charset?: string }
    | { op: 'drop_table'; tables: string[] }
    | { op: 'rename_table'; from: string; to: string }
    | {
        op: 'add_column';
        table: string;
        column: string;
        type?: ColumnType;
        position?: ColumnPosition;
        generated?: 'STORED' | 'VIRTUAL';
        autoIncrement?: boolean;
      }
    | { op: 'drop_column'; table: string; column: string }
    | { op: 'rename_column'; table: string; column: string; to: string }
    | {
        op: 'change_type';
        table: string;
        column: string;
        /** Set by CHANGE COLUMN. */
        newName?: string;
        type: ColumnType;
        position?: ColumnPosition;
        hasUsing?: boolean;
      }
    | { op: 'convert_charset'; table: string; charset?: string }
    | { op: 'set_not_null'; table: string; column: string }
    | { op: 'add_constraint'; table: string; name?: string; notValid: boolean; provesNotNull?: string }
    | { op: 'validate_constraint'; table: string; name: string }
    | { op: 'drop_constraint'; table: string; name: string }
    | { op: 'create_index'; table: string; name?: string; concurrently: boolean; expressions: string[] }
    | { op: 'drop_index'; names: string[]; concurrently: boolean }
    /** MySQL ALTER action that needs no rule of its own beyond the online-DDL class. */
    | { op: 'mysql_other'; label: string; class: MysqlDdlClass }
  );

export type QueryFact = OpBase &
  (
    | { fact: 'dml'; verb: 'UPDATE' | 'DELETE'; table: string; where: 'missing' | 'constant' | 'present' }
    | { fact: 'function_on_column'; fn: string; column: string; operator: string }
    | { fact: 'leading_wildcard'; column: string; operator: string }
    | {
        fact: 'limit';
        ordered: boolean;
        /** Undefined when the value is a parameter or an expression. */
        limit?: number;
        rowOffset?: number;
        /** No FROM, a single aggregate row, or an EXISTS probe: order cannot matter. */
        orderIrrelevant: boolean;
        hasEqualityFilter: boolean;
      }
  );

export type SessionEffect =
  | { effect: 'begin' }
  | { effect: 'end' }
  | { effect: 'lock_timeout'; enabled: boolean; local: boolean }
  | { effect: 'foreign_key_checks'; enabled: boolean };

export interface MysqlClause {
  algorithm?: 'DEFAULT' | 'INSTANT' | 'INPLACE' | 'COPY';
  lock?: 'DEFAULT' | 'NONE' | 'SHARED' | 'EXCLUSIVE';
}

/** Dialect-independent view of one statement. Rules only ever see this. */
export interface Statement {
  dialect: Dialect;
  /** Offsets of the first and one past the last significant character in the source file. */
  offset: number;
  end: number;
  ops: DdlOp[];
  facts: QueryFact[];
  session: SessionEffect[];
  /** Existing tables on which the statement takes a blocking lock (PostgreSQL). */
  locks: { table: string; lock: PgLock; what: string }[];
  /** Set for MySQL ALTER TABLE. */
  mysqlAlter?: { table: string; clause: MysqlClause };
  /** Source of the statement with literals masked and comments removed. */
  maskedText: string;
  /** Problems found while adapting, for example dynamic SQL in a DO block. */
  unanalyzed: { offset: number; reason: string }[];
}
