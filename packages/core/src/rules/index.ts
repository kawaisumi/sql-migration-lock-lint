import { dmlWithoutWhere, leadingWildcardLike, limitWithoutOrderBy, nonSargablePredicate } from './common.js';
import { addColumnPositionLock, dropColumnRebuild, missingLockClause, unsafeColumnTypeChange } from './mysql.js';
import { alterColumnTypeRewrite, missingLockTimeout, notNullWithoutNotValid, requireConcurrentIndex } from './postgres.js';
import type { Rule } from './types.js';

export const RULES: readonly Rule[] = [
  unsafeColumnTypeChange,
  addColumnPositionLock,
  dropColumnRebuild,
  missingLockClause,
  requireConcurrentIndex,
  missingLockTimeout,
  notNullWithoutNotValid,
  alterColumnTypeRewrite,
  dmlWithoutWhere,
  nonSargablePredicate,
  leadingWildcardLike,
  limitWithoutOrderBy,
];

/** Not rules, but valid in configuration and in ignore comments. */
export const PARSE_ERROR = 'PARSE_ERROR';
export const INVALID_SUPPRESSION = 'INVALID_SUPPRESSION';

export const RULE_IDS: readonly string[] = [...RULES.map((r) => r.id), PARSE_ERROR, INVALID_SUPPRESSION];
