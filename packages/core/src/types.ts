import type { Token } from './parser/lexer.js';

export type Dialect = 'mysql' | 'postgres';
export type Severity = 'error' | 'warning' | 'info';
export type Verdict = (typeof VERDICTS)[number];
/** From good to bad. */
export const VERDICTS = ['safe', 'acknowledged', 'unchecked', 'unsafe'] as const;

/** The verdict for several files together. */
export function worstVerdict(verdicts: Verdict[]): Verdict {
  return VERDICTS[Math.max(0, ...verdicts.map((v) => VERDICTS.indexOf(v)))]!;
}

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
   * Complete SQL that can run as it is. It never holds a stand-in for a value:
   * a statement with string literals is described in steps instead, because the
   * literals must not reach CI logs or model context.
   */
  sql?: string;
  /** SQL with <placeholders> to fill in. Does not run until they are replaced. */
  template?: string;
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
  /** The SQL itself says that this effect is accepted. Nothing is left to fix, but a person has to know. */
  acknowledged?: true;
  /** Further statements in this file with the same hint. */
  alsoLines?: number[];
}

/** A finding that a comment hides. */
export interface IgnoredFinding {
  ruleId: string;
  line: number;
  message: string;
}

export interface LintResult {
  dialect: Dialect;
  /** Version the rules were evaluated against. */
  version: string;
  statements: number;
  /**
   * safe: every statement was checked. Nothing blocks for long, fails or deletes data. A missing lock_timeout is a hint unless the configuration raises it.
   * acknowledged: nothing is left to fix, but the SQL accepts an effect that a
   * person has to know about, with a clause or an ignore comment.
   * unchecked: nothing was found, but a part of the file has no rule.
   * unsafe: at least one error or warning.
   */
  verdict: Verdict;
  diagnostics: Diagnostic[];
  /** Hidden by ignore comments. */
  ignored: IgnoredFinding[];
}

export type RuleSetting = 'off' | Severity | [Severity, Record<string, unknown>];

/**
 * prisma: up to version 7. Sends each file as one query, so several statements are one implicit transaction.
 * prisma-8: BEGIN ... COMMIT around each migration. Skips a step whose result is already there.
 * drizzle: BEGIN ... COMMIT around all migrations that are pending.
 */
export type Runner = 'prisma' | 'prisma-8' | 'drizzle';

export interface LintOptions {
  dialect: Dialect;
  version?: string;
  mode?: LintMode;
  rules?: Record<string, RuleSetting>;
  /** The migration tool runs each file in one transaction, although the file does not say BEGIN. PostgreSQL only. Undefined: not known, so problems are hints. */
  singleTransaction?: boolean;
  /** The tool that runs the file, when it is known. PostgreSQL only. singleTransaction wins over what it implies. */
  runner?: Runner;
  /** The file is not a migration of runner, which is only likely to run it. */
  runnerAssumed?: boolean;
  /** Values for ${name}, as Flyway and Liquibase use it. */
  placeholders?: Record<string, string>;
  /** The file undoes another one, so deleting and renaming is its purpose. */
  isDown?: boolean;
  /** Share one instance across the ordered files of a migration directory. */
  history?: import('./history.js').SchemaHistory;
}

/** Position of an ADD / MODIFY column clause. */
export type ColumnPosition = 'FIRST' | 'AFTER';

export interface ColumnPlace {
  position?: ColumnPosition;
  /** Column named by AFTER. */
  after?: string;
}

export interface ColumnType {
  /** Lower-case base type, for example varchar. */
  base: string;
  args: string[];
  unsigned?: boolean;
  charset?: string;
  collate?: string;
  notNull?: boolean;
  hasDefault?: boolean;
  generated?: 'STORED' | 'VIRTUAL';
  autoIncrement?: boolean;
}

export type IndexKind = 'index' | 'unique' | 'primary' | 'fulltext' | 'spatial';

export interface IndexDef {
  name?: string;
  kind: IndexKind;
  /** Plain columns, lower case. */
  columns: string[];
  /** Has a part that is an expression. */
  functional?: boolean;
}

export interface ForeignKey {
  columns: string[];
  table: string;
  /** Empty when the statement leaves them out. */
  references: string[];
}

export type MysqlDdlClass =
  /** No table lock, whatever the clause. */
  | 'metadata'
  /** As cheap as metadata, but the server refuses ALGORITHM=INSTANT for it. */
  | 'metadata-inplace'
  | 'instant'
  | 'online'
  | 'online-rebuild'
  | 'shared'
  | 'copy'
  | 'unknown';

export type PgLock = 'ACCESS EXCLUSIVE' | 'SHARE ROW EXCLUSIVE' | 'SHARE UPDATE EXCLUSIVE' | 'SHARE';

export interface SourceRange {
  start: number;
  end: number;
}

interface OpBase {
  /** Offset of the clause in the source file. */
  offset: number;
}

export type DdlOp = OpBase &
  (
    | {
        op: 'create_table';
        table: string;
        /** The table may have existed before: IF NOT EXISTS, or created inside a DO block. */
        ifNotExists: boolean;
        temporary?: boolean;
        /** ON COMMIT DROP. */
        untilCommit?: boolean;
        /** Undefined when the statement does not list them, for example CREATE TABLE ... AS. */
        columns?: Map<string, ColumnType>;
        indexes?: IndexDef[];
        charset?: string;
        compressed?: boolean;
      }
    | { op: 'create_sequence'; name: string }
    | { op: 'drop_sequence' }
    | { op: 'create_domain'; name: string; constrained: boolean }
    | { op: 'drop_table'; tables: string[]; temporary?: boolean; cascade?: boolean }
    | { op: 'truncate'; tables: string[]; cascade?: boolean }
    /** Inheritance or partitions: a change of one table now reaches the others. */
    | { op: 'link_tables'; tables: string[] }
    /** A database, schema or partition. */
    | { op: 'drop_data'; what: string; name?: string }
    | { op: 'rename_table'; from: string; to: string }
    | {
        op: 'add_column';
        /** The column may have existed before: IF NOT EXISTS, or added inside a DO block. */
        ifNotExists?: boolean;
        table: string;
        column: string;
        type?: ColumnType;
        position?: ColumnPosition;
        /** Column named by AFTER. */
        after?: string;
        /** Source range of FIRST / AFTER x. */
        positionRange?: SourceRange;
        /** DEFAULT (expression) in MySQL. */
        expressionDefault?: boolean;
      }
    | { op: 'drop_column'; table: string; column: string; cascade?: boolean }
    | { op: 'rename_column'; table: string; column: string; to: string }
    | {
        op: 'change_type';
        table: string;
        column: string;
        /** Set by CHANGE COLUMN. */
        newName?: string;
        type: ColumnType;
        position?: ColumnPosition;
        /** Column named by AFTER. */
        after?: string;
        hasUsing?: boolean;
      }
    | { op: 'convert_charset'; table: string; charset?: string }
    | { op: 'set_not_null'; table: string; column: string }
    | {
        op: 'add_constraint';
        table: string;
        name?: string;
        kind: 'foreign' | 'check' | 'unique' | 'primary' | 'exclude' | 'not_null';
        columns: string[];
        notValid: boolean;
        /** UNIQUE / PRIMARY KEY USING INDEX. */
        usingIndex?: boolean;
        /** Table that a foreign key points to. */
        references?: string;
        /** ON DELETE or ON UPDATE changes rows of this table too. */
        cascades?: boolean;
        /** Column that the clause adds together with the constraint. */
        inlineColumn?: string;
        /** Source range of the definition, without CONSTRAINT <name>. */
        definition?: SourceRange;
        provesNotNull?: string;
        /** Added inside a DO block, which can catch the error when the name is taken. */
        maybeOld?: boolean;
      }
    | { op: 'validate_constraint'; table: string; name: string }
    | { op: 'rename_constraint'; table: string }
    | { op: 'drop_constraint'; table: string; name: string }
    | { op: 'create_index'; table: string; name?: string; ifNotExists?: boolean; concurrently: boolean; expressions: string[]; index?: IndexDef }
    | { op: 'rename_index'; from: string; to: string }
    | { op: 'drop_index'; names: string[]; concurrently: boolean }
    /** PostgreSQL rewrite or rebuild under a lock that blocks reads. */
    | {
        op: 'rewrite';
        table: string;
        kind:
          | 'volatile-default'
          | 'unknown-default'
          | 'sequence'
          | 'stored-column'
          | 'domain'
          | 'vacuum-full'
          | 'cluster'
          | 'storage'
          | 'refresh';
        /** What the user wrote, in keywords only. */
        what: string;
        column?: string;
        type?: ColumnType;
        defaultRange?: SourceRange;
        notNull?: boolean;
      }
    | { op: 'reindex'; what: string; name: string }
    /** MySQL ALTER action that needs no rule of its own beyond the online-DDL class. */
    | { op: 'mysql_other'; label: string; class: MysqlDdlClass; index?: IndexDef; dropsIndex?: string; compressed?: boolean; foreignKey?: ForeignKey }
  );

export type QueryFact = OpBase &
  (
    | { fact: 'dml'; verb: 'UPDATE' | 'DELETE'; table: string; where: 'missing' | 'constant' | 'present'; /** Columns compared with a constant, a list or a range (PostgreSQL). */ bounded?: string[]; /** The condition holds for every row in which this column is set. */ allWhereSet?: string }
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
  | { effect: 'end'; rollback?: boolean }
  | { effect: 'rollback_to' }
  /** USE, or a new search_path. Undefined: back to the default. */
  /** byRole: only matters while "$user" is part of the search_path. */
  | { effect: 'schema'; name: string | undefined; local: boolean; byRole?: boolean }
  /** ms: undefined when there is no timeout, or none that can be read. */
  | { effect: 'lock_timeout'; ms: number | undefined; local: boolean }
  | { effect: 'foreign_key_checks'; enabled: boolean }
  /** DISCARD TEMP or ALL. */
  | { effect: 'discard'; all: boolean }
  /** User variables of MySQL. saves: it now holds the sql_mode of the session. */
  | { effect: 'variable'; name: string; saves: boolean }
  /** SET sql_mode = @name. Only harmless when the variable holds an earlier sql_mode. */
  | { effect: 'restore_sql_mode'; name: string; offset: number; reason: string };

export interface MysqlClause {
  algorithm?: 'DEFAULT' | 'INSTANT' | 'INPLACE' | 'COPY';
  lock?: 'DEFAULT' | 'NONE' | 'SHARED' | 'EXCLUSIVE';
}

export interface MysqlAlter {
  table: string;
  clause: MysqlClause;
  /** Decides how ALGORITHM and LOCK are written. */
  style: 'alter' | 'index' | 'optimize';
  /** Everything before the first action. For CREATE INDEX all of it except ALGORITHM and LOCK. */
  head: SourceRange;
  /** Actions without the ALGORITHM and LOCK ones. */
  parts: SourceRange[];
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
  locks: { table: string; lock: PgLock; what: string; offset?: number }[];
  /** Work whose duration grows with a table (PostgreSQL). UPDATE and DELETE are facts. */
  long: { offset: number; what: string }[];
  /** Set for MySQL ALTER TABLE, CREATE INDEX, DROP INDEX and OPTIMIZE TABLE. */
  mysqlAlter?: MysqlAlter;
  tokens: Token[];
  /** Problems found while adapting, for example dynamic SQL in a DO block. */
  unanalyzed: { offset: number; reason: string }[];
  /** Valid parts that no rule looks at. Reported, so that they do not pass for safe. */
  /**
   * With a table or sequence, only when that is not new: it changes what running
   * code sees or may do there. With a constraint, only when it is not a CHECK of this run.
   */
  unchecked: { offset: number; what: string; table?: string; sequence?: string; constraint?: string }[];
  /** Commands that the server refuses inside a transaction block. */
  noTransaction: { offset: number; what: string; insideBlock: boolean }[];
}
