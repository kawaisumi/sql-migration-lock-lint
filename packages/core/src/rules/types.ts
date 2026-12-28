import type { SchemaHistory } from '../history.js';
import type { Dialect, LintMode, LockImpact, PgLock, SafeRewriteGuide, Severity, Statement, Runner } from '../types.js';
import type { Version } from '../version.js';

export interface Finding {
  message: string;
  reason: string;
  /** Offset in the source file. */
  offset: number;
  severity?: Severity;
  /** See Diagnostic. */
  acknowledged?: true;
  /** Findings of a file with the same rule and key are shown as one. */
  merge?: string;
  /** Table the finding is about. Lowers the severity when the table may be new. */
  table?: string;
  lockImpact: LockImpact;
  safeRewriteGuide: SafeRewriteGuide;
}

export interface HeldLock {
  table: string;
  lock: PgLock;
  what: string;
}

export interface RuleContext {
  version: Version;
  versionText: string;
  /** False when no version was given and the worst case is assumed. */
  versionGiven: boolean;
  mode: LintMode;
  history: SchemaHistory;
  /** Offsets of the actions in this statement that an earlier rule already reported. */
  reported: ReadonlySet<number>;
  /** The table was created earlier in this file, so nothing can be blocked on it. */
  isNewTable(table: string): boolean;
  /** Added to an existing table earlier in this file. */
  isNewColumn(table: string, column: string): boolean;
  isNewIndex(name: string): boolean;
  inTransaction: boolean;
  /** inTransaction comes from the singleTransaction setting, not from BEGIN. */
  assumedTransaction: boolean;
  /** Set when the transaction comes from the tool that runs the file. */
  runner: Runner | undefined;
  /** Nobody said whether the migration tool opens a transaction. heldLocks is filled as if it did. */
  maybeTransaction: boolean;
  /** A comment in the file switches the transaction off, against the setting. */
  optedOut: boolean;
  /** Locks on existing tables that block writes and that this transaction already holds. */
  heldLocks: readonly HeldLock[];
  /** The next statements of the file, as far as they can be parsed. */
  following(count: number): Statement[];
  isDown: boolean;
  /** 'maybe': SET LOCAL, which only works if the migration tool opens a transaction. */
  lockTimeoutSet: boolean | 'maybe';
  /** Longest lock_timeout that is accepted, in milliseconds. */
  lockTimeoutLimit: number;
  foreignKeyChecks: boolean;
  /** True when a comment suppresses this rule at the offset. */
  isSuppressed(offset: number): boolean;
  /** Per-rule scratch space that lives as long as the file. */
  memo: Map<string, unknown>;
  options: Record<string, unknown>;
}

export interface RuleDoc {
  title: string;
  why: string;
  versionNotes: string[];
  unsafe: string;
  safe: string;
  references: string[];
}

export interface Rule {
  id: string;
  dialects: readonly Dialect[];
  severity: Severity;
  /** The severity cannot be lowered in the configuration, only switched off. */
  fixedSeverity?: boolean;
  /** Not run in "query" mode, because it is about how a migration is executed. */
  migrationOnly?: boolean;
  /** About the speed of queries. Ignoring it says nothing about how safe the migration is. */
  performanceOnly?: boolean;
  docs: Partial<Record<Dialect, RuleDoc>>;
  check(stmt: Statement, ctx: RuleContext): Finding[];
}
