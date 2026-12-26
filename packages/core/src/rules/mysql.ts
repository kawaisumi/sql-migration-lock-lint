import type { DdlOp, LockImpact, MysqlDdlClass, SafeRewriteGuide, Statement } from '../types.js';
import { classifyMysqlOp, worst } from '../mysql-online-ddl.js';
import { cleanIdentifier, displayName, quoteName, renderType, shortSql, withClause } from '../sql-text.js';
import { atLeast } from '../version.js';
import type { Finding, Rule, RuleContext } from './types.js';

const ONLINE_DDL = 'https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html';
const ALTER_DOC = 'https://dev.mysql.com/doc/refman/8.0/en/alter-table.html';

const COPY_IMPACT: LockImpact = {
  level: 'SHARED',
  blocksReads: false,
  blocksWrites: true,
  tableRewrite: true,
  summary: 'ALGORITHM=COPY rebuilds the whole table and blocks every write until it finishes.',
};
const POSSIBLE_COPY_IMPACT: LockImpact = {
  ...COPY_IMPACT,
  tableRewrite: 'possible',
  summary: 'If the change alters the storage format, MySQL copies the whole table and blocks every write until it finishes.',
};
const ONLINE_REBUILD_IMPACT: LockImpact = {
  level: 'ONLINE_REBUILD',
  blocksReads: false,
  blocksWrites: false,
  tableRewrite: true,
  summary:
    'INPLACE rebuild of the whole table. Writes continue, but expect heavy I/O, extra disk space, replica lag and a short metadata lock at both ends.',
};
const REJECTED_IMPACT: LockImpact = {
  level: 'NONE',
  blocksReads: false,
  blocksWrites: false,
  tableRewrite: false,
  summary: 'MySQL rejects the statement, so nothing is locked but the migration fails.',
};

function versionLabel(ctx: RuleContext): string {
  return ctx.versionGiven ? `MySQL ${ctx.versionText}` : 'MySQL 8.0 (no version given, so the oldest 8.0 release is assumed)';
}

function alterOf(stmt: Statement, ctx: RuleContext): NonNullable<Statement['mysqlAlter']> | undefined {
  const alter = stmt.mysqlAlter;
  return alter && !ctx.isNewTable(alter.table) ? alter : undefined;
}

const INPLACE = 'ALGORITHM=INPLACE, LOCK=NONE';

function bestAddColumnClause(ctx: RuleContext): string {
  return atLeast(ctx.version, 8, 0, 12) ? 'ALGORITHM=INSTANT' : INPLACE;
}

function ghOst(table: string, alter: string): string {
  return `gh-ost --table=${quoteName(table, 'mysql').replaceAll('`', '')} --alter="${alter}" (or pt-online-schema-change with the same --alter)`;
}

// ------------------------------------------------------------------ 1

function expandContract(op: Extract<DdlOp, { op: 'change_type' }>, ctx: RuleContext): SafeRewriteGuide {
  const table = quoteName(op.table, 'mysql');
  const finalName = op.newName ?? op.column;
  const column = quoteName(op.column, 'mysql');
  const temp = quoteName(`${finalName}_new`.slice(0, 64), 'mysql');
  const old = quoteName(`${op.column}_old`.slice(0, 64), 'mysql');
  const renameClause = atLeast(ctx.version, 8, 0, 28) ? 'ALGORITHM=INSTANT' : INPLACE;
  return {
    summary: 'Add a new column, backfill it in batches, then swap the names. No step copies the table.',
    steps: [
      `Add ${temp} with the new definition. Keep it nullable for now.`,
      `Deploy code that writes both ${column} and ${temp}.`,
      `Backfill in primary-key ranges, committing each batch.`,
      `Swap the names once both columns match, then drop ${old} in a later migration.`,
      `Alternative without code changes: ${ghOst(op.table, `MODIFY ${column} <new definition>`)}.`,
    ],
    sql: [
      `ALTER TABLE ${table} ADD COLUMN ${temp} ${renderType(op.type)} NULL, ${bestAddColumnClause(ctx)};`,
      '-- repeat for each primary-key range:',
      `UPDATE ${table} SET ${temp} = ${column} WHERE id BETWEEN 1 AND 10000;`,
      `ALTER TABLE ${table} RENAME COLUMN ${column} TO ${old}, RENAME COLUMN ${temp} TO ${quoteName(finalName, 'mysql')}, ${renameClause};`,
    ].join('\n'),
  };
}

export const unsafeColumnTypeChange: Rule = {
  id: 'mysql/unsafe-column-type-change',
  dialects: ['mysql'],
  severity: 'error',
  docs: {
    mysql: {
      title: 'Changing a column type or character set copies the table',
      why: 'InnoDB can only change a column data type or convert a character set with ALGORITHM=COPY. It rebuilds the table and blocks writes for the whole time. MODIFY and CHANGE pick COPY silently when no ALGORITHM or LOCK clause forbids it.',
      versionNotes: [
        'Applies to every 8.x release.',
        'VARCHAR can grow INPLACE without a rebuild while its byte length stays on the same side of 256 bytes. With utf8mb4 that boundary is between VARCHAR(63) and VARCHAR(64).',
        'Appending members to the end of an ENUM or SET is a metadata change while the storage size stays the same (8.0.12+ INSTANT, INPLACE before).',
        'Changing only nullability rebuilds the table INPLACE and allows writes.',
      ],
      unsafe: 'ALTER TABLE orders MODIFY COLUMN amount BIGINT;',
      safe: "-- fails immediately instead of copying the table:\nALTER TABLE users MODIFY COLUMN name VARCHAR(60), ALGORITHM=INPLACE, LOCK=NONE;",
      references: [ONLINE_DDL],
    },
  },
  check(stmt, ctx) {
    const alter = alterOf(stmt, ctx);
    if (!alter) return [];
    const { algorithm, lock } = alter.clause;
    // The server refuses a copy under these clauses, so an unproven change cannot lock the table.
    const guarded = algorithm === 'INPLACE' || algorithm === 'INSTANT' || lock === 'NONE';
    const findings: Finding[] = [];

    for (const op of stmt.ops) {
      if (op.op === 'convert_charset') {
        const charset = cleanIdentifier(op.charset ?? 'utf8mb4');
        findings.push({
          offset: op.offset,
          message: `CONVERT TO CHARACTER SET copies table ${displayName(op.table)} and blocks writes.`,
          reason: guarded
            ? 'Converting a character set needs ALGORITHM=COPY. With the given ALGORITHM / LOCK clause MySQL rejects the statement.'
            : 'Converting a character set rewrites every text value, which InnoDB only supports with ALGORITHM=COPY.',
          lockImpact: guarded ? REJECTED_IMPACT : COPY_IMPACT,
          safeRewriteGuide: {
            summary: 'Convert existing data with an online schema change tool. Only change the default for new columns in the migration.',
            steps: [
              `Change the table default, which is metadata only: see sql.`,
              `Convert existing columns with ${ghOst(op.table, `CONVERT TO CHARACTER SET ${charset}`)}.`,
            ],
            sql: `ALTER TABLE ${quoteName(op.table, 'mysql')} DEFAULT CHARACTER SET ${charset}, ${INPLACE};`,
          },
        });
        continue;
      }
      if (op.op !== 'change_type') continue;

      const cls = classifyMysqlOp({ ...op, position: undefined } as DdlOp, ctx.version, ctx.history);
      if (cls === 'instant' || cls === 'online' || cls === 'online-rebuild') continue;
      if (cls === 'unknown' && guarded) continue;

      const certain = cls === 'copy';
      // Growing a VARCHAR or appending an ENUM member is common and often free.
      const oftenFree = /^(varchar|enum|set)$/.test(op.type.base);
      const target = `${displayName(op.table)}.${displayName(op.column)}`;
      const verify = withClause(stmt.maskedText, INPLACE);
      findings.push({
        offset: op.offset,
        severity: certain || !oftenFree ? 'error' : 'warning',
        message:
          certain && guarded
            ? `Changing the type of ${target} needs a table copy, which the ALGORITHM / LOCK clause forbids.`
            : `Changing the definition of ${target} to ${renderType(op.type)} ${certain ? 'copies' : 'can copy'} the whole table and ${certain ? 'blocks' : 'block'} writes.`,
        reason: certain
          ? guarded
            ? 'This change alters the storage format. MySQL only supports it with ALGORITHM=COPY, so the statement fails.'
            : 'This change alters the storage format, which InnoDB only supports with ALGORITHM=COPY.'
          : `The previous definition is not visible here. A data type or character set change needs ALGORITHM=COPY${
              op.type.base === 'varchar'
                ? '. Growing a VARCHAR is free only while its byte length stays below 256, or was already 256 or more'
                : oftenFree
                  ? '. Appending members at the end of the list is free while the storage size stays the same'
                  : ''
            }.`,
        lockImpact: certain ? (guarded ? REJECTED_IMPACT : COPY_IMPACT) : POSSIBLE_COPY_IMPACT,
        safeRewriteGuide:
          !certain && oftenFree && verify
            ? {
                summary: `Add ${INPLACE}. MySQL then refuses the statement instead of copying the table.`,
                steps: [
                  'Run the statement in sql. It succeeds without blocking writes when the change is compatible.',
                  "If MySQL answers with error 1846, the change needs a copy: add a new column, backfill it in batches and swap the names, or use gh-ost / pt-online-schema-change.",
                ],
                sql: verify,
              }
            : expandContract(op, ctx),
      });
    }
    return findings;
  },
};

// ------------------------------------------------------------------ 2

export const addColumnPositionLock: Rule = {
  id: 'mysql/add-column-position-lock',
  dialects: ['mysql'],
  severity: 'error',
  docs: {
    mysql: {
      title: 'ADD COLUMN ... FIRST / AFTER rebuilds the table before 8.0.29',
      why: 'Until MySQL 8.0.29, ALGORITHM=INSTANT can only add a column at the end of the table. With FIRST or AFTER the statement silently becomes an INPLACE rebuild of the whole table. Writes continue, but large tables see heavy I/O and replica lag.',
      versionNotes: [
        '8.0.0 to 8.0.11: no INSTANT ADD COLUMN. Every ADD COLUMN rebuilds the table INPLACE.',
        '8.0.12 to 8.0.28: INSTANT only without FIRST / AFTER.',
        '8.0.29+: INSTANT at any position, up to 64 row versions per table before a rebuild is needed.',
      ],
      unsafe: 'ALTER TABLE users ADD COLUMN nickname VARCHAR(50) AFTER email; -- on 8.0.28',
      safe: 'ALTER TABLE users ADD COLUMN nickname VARCHAR(50), ALGORITHM=INSTANT;',
      references: [ONLINE_DDL],
    },
  },
  check(stmt, ctx) {
    const alter = alterOf(stmt, ctx);
    // An explicit INPLACE is an informed choice: the rebuild is online.
    if (!alter || atLeast(ctx.version, 8, 0, 29) || alter.clause.algorithm === 'INPLACE') return [];
    const rejected = alter.clause.algorithm === 'INSTANT';
    return stmt.ops.flatMap((op): Finding[] => {
      if (op.op !== 'add_column' || !op.position || op.generated) return [];
      const clause = bestAddColumnClause(ctx);
      const appended = shortSql(stmt.maskedText)?.replace(/\s+(?:FIRST\b|AFTER\s+(?:`(?:[^`]|``)+`|[^\s,;()]+))/gi, '');
      const sql = appended && withClause(appended, clause);
      const keep = withClause(stmt.maskedText, INPLACE);
      return [
        {
          offset: op.offset,
          message: `ADD COLUMN ${displayName(op.column)} ... ${op.position} ${rejected ? 'cannot use ALGORITHM=INSTANT' : `rebuilds table ${displayName(op.table)}`} on ${versionLabel(ctx)}.`,
          reason: rejected
            ? 'Before 8.0.29, INSTANT can only add a column at the end of the table. MySQL rejects this statement.'
            : 'Before 8.0.29, INSTANT can only add a column at the end of the table, so MySQL falls back to an INPLACE rebuild of the whole table.',
          lockImpact: rejected ? REJECTED_IMPACT : ONLINE_REBUILD_IMPACT,
          safeRewriteGuide: {
            summary: `Drop ${op.position} and add the column at the end. Column order has no effect on queries that name their columns.`,
            steps: [
              `Use the statement in sql${clause === INPLACE ? ' (before 8.0.12 every ADD COLUMN rebuilds the table, this one stays online)' : ''}.`,
              ...(keep ? [`If the position is required, accept the online rebuild explicitly: ${keep}`] : []),
              'Upgrading to 8.0.29 or later makes any position INSTANT.',
            ],
            ...(sql ? { sql } : {}),
          },
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 3

export const dropColumnRebuild: Rule = {
  id: 'mysql/drop-column-rebuild',
  dialects: ['mysql'],
  severity: 'error',
  docs: {
    mysql: {
      title: 'DROP COLUMN rebuilds the table before 8.0.29',
      why: 'DROP COLUMN only became INSTANT in MySQL 8.0.29. Earlier releases rebuild the whole table INPLACE. Writes continue, but the rebuild needs disk space for a second copy and makes replicas lag.',
      versionNotes: ['Before 8.0.29: INPLACE rebuild.', '8.0.29+: INSTANT by default, up to 64 row versions per table before a rebuild is needed.'],
      unsafe: 'ALTER TABLE users DROP COLUMN legacy_flag; -- on 8.0.28',
      safe: 'ALTER TABLE users DROP COLUMN legacy_flag, ALGORITHM=INPLACE, LOCK=NONE; -- or gh-ost / pt-online-schema-change',
      references: [ONLINE_DDL, 'https://github.com/github/gh-ost'],
    },
  },
  check(stmt, ctx) {
    const alter = alterOf(stmt, ctx);
    if (!alter || atLeast(ctx.version, 8, 0, 29) || alter.clause.algorithm === 'INPLACE') return [];
    const rejected = alter.clause.algorithm === 'INSTANT';
    return stmt.ops.flatMap((op): Finding[] => {
      if (op.op !== 'drop_column') return [];
      const sql = withClause(stmt.maskedText, INPLACE);
      return [
        {
          offset: op.offset,
          message: `DROP COLUMN ${displayName(op.column)} ${rejected ? 'cannot use ALGORITHM=INSTANT' : `rebuilds table ${displayName(op.table)}`} on ${versionLabel(ctx)}.`,
          reason: rejected
            ? 'INSTANT DROP COLUMN needs MySQL 8.0.29. This server rejects the statement.'
            : 'INSTANT DROP COLUMN needs MySQL 8.0.29. Earlier versions rebuild the whole table.',
          lockImpact: rejected ? REJECTED_IMPACT : ONLINE_REBUILD_IMPACT,
          safeRewriteGuide: {
            summary: 'Accept an online rebuild explicitly for small tables. Use an online schema change tool for large ones.',
            steps: [
              'First deploy code that no longer reads or writes the column.',
              'Small table: run the statement in sql. LOCK=NONE makes MySQL fail rather than block writes.',
              `Large table or lag-sensitive replicas: ${ghOst(op.table, `DROP COLUMN ${quoteName(op.column, 'mysql').replaceAll('`', '')}`)}.`,
              'Or postpone the drop until the server runs 8.0.29 or later, where it is INSTANT.',
            ],
            ...(sql ? { sql } : {}),
          },
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 4

const BLOCKING_LABEL: Partial<Record<MysqlDdlClass, string>> = {
  shared: 'ALGORITHM=INPLACE with LOCK=SHARED, which blocks writes',
  copy: 'ALGORITHM=COPY, which blocks writes',
};

export const missingLockClause: Rule = {
  id: 'mysql/missing-lock-clause',
  dialects: ['mysql'],
  severity: 'warning',
  migrationOnly: true,
  docs: {
    mysql: {
      title: 'ALTER TABLE without a clause that guarantees an online change',
      why: 'Without ALGORITHM / LOCK, MySQL silently falls back from INSTANT to INPLACE to COPY. A FULLTEXT index, ROW_FORMAT=COMPRESSED or 64 row versions are enough to turn an instant change into a rebuild. With an explicit clause MySQL returns an error instead of locking the table.',
      versionNotes: [
        'ALGORITHM=INSTANT needs 8.0.12+ and cannot be combined with LOCK=NONE, SHARED or EXCLUSIVE (error 1221).',
        'ALGORITHM=INPLACE alone can still take LOCK=SHARED, so add LOCK=NONE.',
        'Foreign keys can only be added INPLACE while foreign_key_checks is OFF.',
      ],
      unsafe: 'ALTER TABLE users ADD INDEX idx_email (email);',
      safe: 'ALTER TABLE users ADD INDEX idx_email (email), ALGORITHM=INPLACE, LOCK=NONE;',
      references: [ALTER_DOC, ONLINE_DDL],
    },
  },
  check(stmt, ctx) {
    const alter = alterOf(stmt, ctx);
    if (!alter) return [];
    const classes = stmt.ops.map((op) =>
      op.op === 'mysql_other' && op.label === 'ADD FOREIGN KEY' && !ctx.foreignKeyChecks
        ? 'online'
        : classifyMysqlOp(op, ctx.version, ctx.history),
    );
    const cls = worst(classes);
    const { algorithm, lock } = alter.clause;
    const known = !classes.includes('unknown');
    const table = displayName(alter.table);
    const impact: LockImpact =
      cls === 'copy' || cls === 'shared'
        ? { ...COPY_IMPACT, tableRewrite: cls === 'copy' ? true : 'possible', summary: `MySQL uses ${BLOCKING_LABEL[cls]}.` }
        : {
            level: 'UNKNOWN',
            blocksReads: false,
            blocksWrites: true,
            tableRewrite: 'possible',
            summary: 'If the online path is not available for this table, MySQL silently copies it and blocks writes.',
          };
    const find = (message: string, reason: string, lockImpact = impact): Finding[] => [
      { offset: stmt.offset, message, reason, lockImpact, safeRewriteGuide: this.guide(stmt, ctx, cls) },
    ];

    if (algorithm === 'INSTANT') {
      if (lock && lock !== 'DEFAULT') {
        return find(
          `ALGORITHM=INSTANT cannot be combined with LOCK=${lock}.`,
          'MySQL rejects this combination with error 1221. INSTANT already takes no table lock.',
          REJECTED_IMPACT,
        );
      }
      // The two rules above explain INSTANT ADD / DROP COLUMN on old versions.
      const explained = stmt.ops.some((op) => op.op === 'drop_column' || (op.op === 'add_column' && op.position));
      const possible = cls === 'metadata' || cls === 'instant' || !known;
      if (possible || (explained && !atLeast(ctx.version, 8, 0, 29))) return [];
      return find(
        `This ALTER TABLE on ${table} cannot run with ALGORITHM=INSTANT on ${versionLabel(ctx)}.`,
        'At least one action is not supported by INSTANT, so MySQL rejects the statement.',
        REJECTED_IMPACT,
      );
    }
    if (cls === 'metadata') return [];

    const needsLock = known && (cls === 'copy' || cls === 'shared');
    if (lock === 'NONE') {
      if (!needsLock || stmt.ops.some((op) => op.op === 'change_type' || op.op === 'convert_charset')) return [];
      return find(
        `This ALTER TABLE on ${table} cannot run with LOCK=NONE.`,
        `At least one action needs ${BLOCKING_LABEL[cls]}, so MySQL rejects the statement.`,
        REJECTED_IMPACT,
      );
    }
    // A write lock that cannot be avoided and is spelled out is not a silent fallback.
    if (needsLock && (lock === 'SHARED' || lock === 'EXCLUSIVE' || algorithm === 'COPY')) return [];
    if (lock === 'SHARED' || lock === 'EXCLUSIVE' || algorithm === 'COPY') {
      return find(
        `This ALTER TABLE asks MySQL to block writes on ${table}.`,
        'The change can run online, but the given ALGORITHM / LOCK clause blocks writes for its whole duration.',
        COPY_IMPACT,
      );
    }
    return find(
      `ALTER TABLE on ${table} has no clause that guarantees an online change.`,
      algorithm === 'INPLACE'
        ? 'ALGORITHM=INPLACE without LOCK=NONE still allows MySQL to block writes.'
        : needsLock
          ? `This change needs ${BLOCKING_LABEL[cls]}, and nothing in the statement says so.`
          : 'Without ALGORITHM / LOCK, MySQL silently falls back to a table copy when the online path is unavailable.',
    );
  },
  guide(stmt: Statement, ctx: RuleContext, cls: MysqlDdlClass): SafeRewriteGuide {
    const typeChange = stmt.ops.some(
      (op) =>
        op.op === 'convert_charset' ||
        (op.op === 'change_type' && needsTypeGuide(classifyMysqlOp(op, ctx.version, ctx.history), op.type.base)),
    );
    if (typeChange) {
      return {
        summary: 'Follow the guide of mysql/unsafe-column-type-change. A clause alone does not make this change online.',
        steps: [
          'Replace the type change as described there, which also resolves this finding.',
          `Only if the data type stays the same (for example a NULL / NOT NULL change), add ${INPLACE} instead.`,
        ],
      };
    }
    const foreignKey = stmt.ops.some((op) => op.op === 'mysql_other' && op.label === 'ADD FOREIGN KEY');
    if (foreignKey) {
      const alter = withClause(stmt.maskedText, INPLACE);
      return {
        summary: 'Add the foreign key INPLACE with foreign_key_checks off, after checking the data yourself.',
        steps: [
          'Find orphaned rows first, because MySQL does not validate existing rows in this mode.',
          'Run the statements in sql in one session.',
        ],
        ...(alter ? { sql: `SET SESSION foreign_key_checks = OFF;\n${alter}\nSET SESSION foreign_key_checks = ON;` } : {}),
      };
    }
    if (cls === 'copy') {
      return {
        summary: 'MySQL cannot make this change online. Use an online schema change tool, or schedule it and say so explicitly.',
        steps: [
          `Large table: ${ghOst(stmt.mysqlAlter?.table ?? '', '<the same actions>')}.`,
          'Small table: run the statement in sql in a maintenance window. The explicit clause documents that writes are blocked.',
        ],
        ...optional(withClause(stmt.maskedText, 'ALGORITHM=COPY, LOCK=SHARED')),
      };
    }
    if (cls === 'shared') {
      return {
        summary: 'This change blocks writes in every MySQL 8 release. Schedule it and say so explicitly, or use an online schema change tool.',
        steps: ['Run the statement in sql in a maintenance window.', 'On a large table use gh-ost or pt-online-schema-change instead.'],
        ...optional(withClause(stmt.maskedText, 'ALGORITHM=INPLACE, LOCK=SHARED')),
      };
    }
    const instant = cls === 'instant' || cls === 'metadata';
    return {
      summary: `Add ${instant ? 'ALGORITHM=INSTANT' : INPLACE}, so MySQL fails fast instead of silently locking the table.`,
      steps: [
        'Run the statement in sql.',
        instant
          ? `If MySQL rejects INSTANT for this table, retry with ${INPLACE}, which rebuilds the table online.`
          : 'If MySQL rejects it, the change needs a table copy: use gh-ost or pt-online-schema-change.',
      ],
      ...optional(withClause(stmt.maskedText, instant ? 'ALGORITHM=INSTANT' : INPLACE)),
    };
  },
} as Rule & { guide(stmt: Statement, ctx: RuleContext, cls: MysqlDdlClass): SafeRewriteGuide };

/** Growing a VARCHAR or appending an ENUM member is often free, so there a clause is a real answer. */
function needsTypeGuide(cls: MysqlDdlClass, base: string): boolean {
  return cls === 'copy' || (cls === 'unknown' && !/^(varchar|enum|set)$/.test(base));
}

function optional(sql: string | undefined): { sql?: string } {
  return sql && shortSql(sql) ? { sql } : {};
}
