import { dmlWithoutWhere, leadingWildcardLike, limitWithoutOrderBy, nonSargablePredicate } from './common.js';
import { addColumnPositionLock, dropColumnRebuild, instantDdlBug, missingLockClause, unsafeColumnTypeChange } from './mysql.js';
import {
  alterColumnTypeRewrite,
  constraintWithoutNotValid,
  longLockInTransaction,
  missingLockTimeout,
  notNullWithoutNotValid,
  requireConcurrentIndex,
  tableRewrite,
} from './postgres.js';
import { breakingRename, dataLoss } from './schema.js';
import type { Rule } from './types.js';

export const RULES: readonly Rule[] = [
  unsafeColumnTypeChange,
  addColumnPositionLock,
  dropColumnRebuild,
  instantDdlBug,
  // Last of the MySQL rules: it leaves out what the others reported.
  missingLockClause,
  requireConcurrentIndex,
  missingLockTimeout,
  notNullWithoutNotValid,
  alterColumnTypeRewrite,
  tableRewrite,
  constraintWithoutNotValid,
  longLockInTransaction,
  // After the lock rules, which skip what others reported.
  dataLoss,
  breakingRename,
  dmlWithoutWhere,
  nonSargablePredicate,
  leadingWildcardLike,
  limitWithoutOrderBy,
];

/** Not rules, but valid in configuration and in ignore comments. */
export const PARSE_ERROR = 'PARSE_ERROR';
export const UNCHECKED_STATEMENT = 'UNCHECKED_STATEMENT';
export const INVALID_SUPPRESSION = 'INVALID_SUPPRESSION';

export const RULE_IDS: readonly string[] = [...RULES.map((r) => r.id), PARSE_ERROR, UNCHECKED_STATEMENT, INVALID_SUPPRESSION];
