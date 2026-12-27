import type { SchemaHistory } from '../history.js';
import type { Dialect, LintMode, LockImpact, SafeRewriteGuide, Severity, Statement } from '../types.js';
import type { Version } from '../version.js';

export interface Finding {
  message: string;
  reason: string;
  /** Offset in the source file. */
  offset: number;
  severity?: Severity;
  /** Table the finding is about. Lowers the severity when the table may be new. */
  table?: string;
  lockImpact: LockImpact;
  safeRewriteGuide: SafeRewriteGuide;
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
  isNewIndex(name: string): boolean;
  inTransaction: boolean;
  /** 'maybe': SET LOCAL, which only works if the migration tool opens a transaction. */
  lockTimeoutSet: boolean | 'maybe';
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
  docs: Partial<Record<Dialect, RuleDoc>>;
  check(stmt: Statement, ctx: RuleContext): Finding[];
}
