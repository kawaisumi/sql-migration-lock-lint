import { RULES, INVALID_SUPPRESSION, PARSE_ERROR } from './rules/index.js';
import type { RuleDoc } from './rules/types.js';
import type { Dialect, Severity } from './types.js';

export { lint, validateRuleSettings, MAX_INPUT_LENGTH } from './engine.js';
export { initialize } from './parser/index.js';
export { SchemaHistory } from './history.js';
export { DEFAULT_VERSION, parseVersion, resolveVersion } from './version.js';
export { INVALID_SUPPRESSION, PARSE_ERROR };
export type { RuleDoc } from './rules/types.js';
export type {
  Diagnostic,
  Dialect,
  LintMode,
  LintOptions,
  LintResult,
  LockImpact,
  RuleSetting,
  SafeRewriteGuide,
  Severity,
} from './types.js';

export interface RuleInfo {
  id: string;
  dialects: readonly Dialect[];
  severity: Severity;
  docs: Partial<Record<Dialect, RuleDoc>>;
}

const PARSE_ERROR_DOC: RuleDoc = {
  title: 'The statement could not be analyzed',
  why: 'SQL that the parser does not understand is never reported as safe. This covers malformed SQL, syntax the linter does not support, and dynamic SQL inside DO blocks.',
  versionNotes: ['Can be lowered to "warning" in the configuration, but not switched off.'],
  unsafe: 'ALTER TABLE users ADD COLUM nickname text;',
  safe: 'ALTER TABLE users ADD COLUMN nickname text;',
  references: [],
};

const SUPPRESSION_DOC: RuleDoc = {
  title: 'An ignore comment has no effect',
  why: 'The comment names no rule, or one that does not exist. Without this check a typo would look like a working exception.',
  versionNotes: [],
  unsafe: '-- lock-lint-ignore require-concurrent-index',
  safe: '-- lock-lint-ignore pg/require-concurrent-index: new empty table',
  references: [],
};

const BOTH: readonly Dialect[] = ['mysql', 'postgres'];

export const ruleCatalog: readonly RuleInfo[] = [
  ...RULES.map(({ id, dialects, severity, docs }) => ({ id, dialects, severity, docs })),
  { id: PARSE_ERROR, dialects: BOTH, severity: 'error', docs: { mysql: PARSE_ERROR_DOC, postgres: PARSE_ERROR_DOC } },
  { id: INVALID_SUPPRESSION, dialects: BOTH, severity: 'warning', docs: { mysql: SUPPRESSION_DOC, postgres: SUPPRESSION_DOC } },
];
