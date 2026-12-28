import type { DdlOp, LockImpact, MysqlDdlClass, SafeRewriteGuide, Statement } from '../types.js';
import { blocksWrites, classifyMysqlOp, classifyMysqlOps, hasNoImplicitDefault, rowVersionLimit, worst } from '../mysql-online-ddl.js';
import { displayName, quoteName, renderType, RUN_SQL, withClause } from '../sql-text.js';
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

export const INPLACE = 'ALGORITHM=INPLACE, LOCK=NONE';

/** 8.0.29 has a bug in INSTANT ADD / DROP COLUMN that corrupts data. */
function hasInstantBug(ctx: RuleContext): boolean {
  return ctx.version.join('.') === '8.0.29';
}

export function bestAddColumnClause(ctx: RuleContext): string {
  return atLeast(ctx.version, 8, 0, 12) && !hasInstantBug(ctx) ? 'ALGORITHM=INSTANT' : INPLACE;
}

/** For a shell, so a name that is not plain is left out instead of being quoted. */
function ghOst(table: string, alter: string): string {
  const plainName = quoteName(table, 'mysql').replaceAll('`', '');
  if (!/^[A-Za-z0-9_.]+$/.test(plainName) || !/^[A-Za-z0-9_ .,()<>]+$/.test(alter)) {
    return 'gh-ost --table=<table> --alter="<the same change>" (or pt-online-schema-change with the same --alter)';
  }
  return `gh-ost --table=${plainName} --alter="${alter}" (or pt-online-schema-change with the same --alter)`;
}

/** Prisma puts all changes of a table into one ALTER TABLE, and one action decides for all of them. */
function allActionsTake(stmt: Statement, ctx: RuleContext, clause: string, atEnd = false): boolean {
  // Asked again for each of what can be thousands of actions.
  const known = ACTIONS_TAKE.get(stmt) ?? new Map<string, boolean>();
  ACTIONS_TAKE.set(stmt, known);
  const key = `${clause} ${atEnd}`;
  const answer = known.get(key) ?? checkActions(stmt, ctx, clause, atEnd);
  known.set(key, answer);
  return answer;
}
const ACTIONS_TAKE = new WeakMap<Statement, Map<string, boolean>>();

function checkActions(stmt: Statement, ctx: RuleContext, clause: string, atEnd: boolean): boolean {
  const ops = atEnd ? stmt.ops.map((op) => (op.op === 'add_column' ? { ...op, position: undefined } : op) as DdlOp) : stmt.ops;
  const classes = classifyMysqlOps(ops, stmt.mysqlAlter!.table, ctx.version, ctx.history);
  return classes.every((c) => (clause === 'ALGORITHM=INSTANT' ? c === 'instant' || c === 'metadata' : !blocksWrites(c)));
}

function addsColumnThatFails(stmt: Statement): boolean {
  const answer = COLUMN_FAILS.get(stmt) ?? stmt.ops.some((op) => op.op === 'add_column' && hasNoImplicitDefault(op.type));
  COLUMN_FAILS.set(stmt, answer);
  return answer;
}
const COLUMN_FAILS = new WeakMap<Statement, boolean>();

/** Steps and SQL for the same statement with another ALGORITHM / LOCK clause. */
function clauseGuide(stmt: Statement, ctx: RuleContext, clause: string, then: string[], skip: { start: number; end: number }[] = []): Pick<SafeRewriteGuide, 'steps' | 'sql'> {
  if (!allActionsTake(stmt, ctx, clause, skip.length > 0)) {
    return { steps: [`Move this action into an ALTER TABLE of its own, with ${clause}. MySQL refuses that clause for the statement as a whole, because another action in it cannot run that way.`, ...then] };
  }
  const { sql, step } = withClause(stmt, clause, skip);
  // With a clause it would fail all the same, so sql/required-column-without-default comes first.
  const fails = addsColumnThatFails(stmt);
  return { steps: [step, ...then], ...(sql && !fails ? { sql } : {}) };
}

// ------------------------------------------------------------------ 1

type ChangeType = Extract<DdlOp, { op: 'change_type' }>;

const cut = (name: string, suffix: string): string => quoteName(`${name.slice(0, 64 - suffix.length)}${suffix}`, 'mysql');

/**
 * A new column is only equal to the old one if writes that happen during the
 * backfill reach it too, and if it gets back everything that was attached to
 * the old one. verify/type-change.mjs runs this against real servers.
 */
function expandContract(op: ChangeType, ctx: RuleContext): SafeRewriteGuide {
  const table = quoteName(op.table, 'mysql');
  const column = quoteName(op.column, 'mysql');
  const finalName = op.newName ?? op.column;
  const tool = `${ghOst(op.table, `MODIFY ${column.replaceAll('`', '')} <new definition>`)}. It copies the table in the background, keeps writes in sync and rebuilds keys and defaults.`;
  const known = ctx.history.columnType(op.table, op.column);
  const primary = ctx.history.isPrimaryKey(op.table, op.column) ?? op.column.toLowerCase() === 'id';
  const keys = 'Foreign keys that point to this column must get the same type in the same maintenance step.';
  if (primary || known?.autoIncrement || op.type.autoIncrement) {
    return {
      summary: 'This column is, or looks like, the primary key. Use an online schema change tool. Do not swap columns by hand.',
      steps: [
        `Run ${tool}`,
        'Adding a second column and renaming it would leave the primary key, AUTO_INCREMENT and all foreign keys on the old column.',
        keys,
      ],
    };
  }
  const fresh = cut(finalName, '_new');
  const old = cut(op.column, '_old');
  const type = renderType(op.type, 'mysql');
  const insert = cut(`${op.table.split('.').at(-1)}_${finalName}`, '_sync_ins');
  const update = cut(`${op.table.split('.').at(-1)}_${finalName}`, '_sync_upd');
  const instant = atLeast(ctx.version, 8, 0, 28) ? 'ALGORITHM=INSTANT' : INPLACE;
  const indexes = ctx.history.indexesOn(op.table, op.column).filter((i) => !i.functional);
  const addIndex = (kind: string, name: string, columns: string): string =>
    `ALTER TABLE ${table} ADD ${kind}INDEX ${name} (${columns}), ALGORITHM=INPLACE, LOCK=${kind === 'FULLTEXT ' ? 'SHARED' : 'NONE'};`;
  const indexSql = indexes.map((i) =>
    addIndex(
      i.kind === 'unique' ? 'UNIQUE ' : i.kind === 'fulltext' ? 'FULLTEXT ' : i.kind === 'spatial' ? 'SPATIAL ' : '',
      cut(i.name ?? finalName, '_new'),
      i.columns.map((c) => (c === op.column.toLowerCase() ? fresh : quoteName(c, 'mysql'))).join(', '),
    ),
  );
  const notNull = op.type.notNull ?? false;
  const definition = `${notNull ? ' NOT NULL' : ' NULL'}${op.type.hasDefault ? ' DEFAULT <default>' : ''}`;
  return {
    summary: 'Prefer gh-ost or pt-online-schema-change. By hand, sync the writes to a new column, rebuild what the old one had, then swap.',
    steps: [
      `Run ${tool} This is the safest way.`,
      'By hand: follow template. Fill in every <...> first. The triggers keep rows in sync that are written during the backfill.',
      'Do not skip the triggers, or the writes made during the backfill are lost at the swap.',
      known
        ? `Before the swap, ${fresh} needs the NOT NULL, DEFAULT and indexes that are in template, and by hand every foreign key and CHECK of ${column}.`
        : `The table definition is not visible here. Look at SHOW CREATE TABLE ${table}: before the swap, ${fresh} needs every index, UNIQUE key, foreign key, CHECK, NOT NULL and DEFAULT of ${column}. If ${column} is part of the primary key, use the tool instead.`,
      `Drop ${old} in a later migration, once nothing reads it.`,
    ],
    template: [
      `ALTER TABLE ${table} ADD COLUMN ${fresh} ${type} NULL, ${bestAddColumnClause(ctx)};`,
      `CREATE TRIGGER ${insert} BEFORE INSERT ON ${table} FOR EACH ROW SET NEW.${fresh} = NEW.${column};`,
      `CREATE TRIGGER ${update} BEFORE UPDATE ON ${table} FOR EACH ROW SET NEW.${fresh} = NEW.${column};`,
      '-- repeat for each range up to the highest key at this point, and commit after each one:',
      `UPDATE ${table} SET ${fresh} = ${column} WHERE <primary key> BETWEEN <first id> AND <last id>;`,
      '-- must return 0:',
      `SELECT COUNT(*) FROM ${table} WHERE ${column} IS NOT NULL AND ${fresh} IS NULL;`,
      ...(notNull || op.type.hasDefault ? [`ALTER TABLE ${table} MODIFY COLUMN ${fresh} ${type}${definition}, ${INPLACE};`] : []),
      ...(known ? indexSql : [`${addIndex('', '<index name>', `<same columns, with ${fresh}>`)} -- for each index on the old column`]),
      '-- the lock makes the swap and the end of the triggers one step for writers:',
      `LOCK TABLES ${table} WRITE;`,
      `DROP TRIGGER ${insert};`,
      `DROP TRIGGER ${update};`,
      ...(known && !known.notNull ? [] : [`ALTER TABLE ${table} ALTER COLUMN ${column} SET DEFAULT <any value of the old type>; -- new rows no longer fill it`]),
      `ALTER TABLE ${table} RENAME COLUMN ${column} TO ${old}, RENAME COLUMN ${fresh} TO ${quoteName(finalName, 'mysql')}, ${instant};`,
      'UNLOCK TABLES;',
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
        const charset = op.charset ?? 'utf8mb4';
        findings.push({
          offset: op.offset,
          table: op.table,
          message: `CONVERT TO CHARACTER SET copies table ${displayName(op.table)} and blocks writes.`,
          reason: guarded
            ? 'Converting a character set needs ALGORITHM=COPY. With the given ALGORITHM / LOCK clause MySQL rejects the statement.'
            : 'Converting a character set rewrites every text value, which InnoDB only supports with ALGORITHM=COPY.',
          lockImpact: guarded ? REJECTED_IMPACT : COPY_IMPACT,
          safeRewriteGuide: {
            summary: 'Convert existing data with an online schema change tool. No plain ALTER TABLE does this without blocking writes.',
            steps: [
              `Convert the table with ${ghOst(op.table, `CONVERT TO CHARACTER SET ${charset}`)}.`,
              `Until then, this gives new columns the right default, and leaves every existing column as it is: ALTER TABLE ${quoteName(op.table, 'mysql')} DEFAULT CHARACTER SET ${charset}, ${INPLACE};`,
            ],
          },
        });
        continue;
      }
      if (op.op !== 'change_type') continue;

      const cls = classifyMysqlOp({ ...op, position: undefined } as DdlOp, ctx.version, ctx.history);
      // A generated column has nothing to backfill, so the general rule covers it.
      if (op.type.generated) continue;
      if (cls === 'instant' || cls === 'online' || cls === 'online-rebuild') continue;
      if (cls === 'unknown' && guarded) continue;

      const certain = cls === 'copy';
      // Growing a VARCHAR or appending an ENUM member is common and often free.
      const oftenFree = /^(varchar|enum|set)$/.test(op.type.base);
      const target = `${displayName(op.table)}.${displayName(op.column)}`;
      findings.push({
        offset: op.offset,
        table: op.table,
        severity: certain || !oftenFree ? 'error' : 'warning',
        message:
          certain && guarded
            ? `Changing the type of ${target} needs a table copy, which the ALGORITHM / LOCK clause forbids.`
            : `Changing the definition of ${target} to ${renderType(op.type, 'mysql')} ${certain ? 'copies' : 'can copy'} the whole table and ${certain ? 'blocks' : 'block'} writes.`,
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
          !certain && oftenFree
            ? {
                summary: `Add ${INPLACE}. MySQL then refuses the statement instead of copying the table.`,
                ...clauseGuide(stmt, ctx, INPLACE, [
                  'It succeeds without blocking writes when the change is compatible.',
                  'If MySQL answers with error 1846, the change needs a copy: use gh-ost or pt-online-schema-change.',
                ]),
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
  severity: 'warning',
  docs: {
    mysql: {
      title: 'ADD COLUMN ... FIRST / AFTER rebuilds the table before 8.0.29',
      why: 'Until MySQL 8.0.29, ALGORITHM=INSTANT can only add a column at the end of the table. With FIRST or AFTER the statement silently becomes an INPLACE rebuild of the whole table. Writes continue, but large tables see heavy I/O and replica lag.',
      versionNotes: [
        '8.0.0 to 8.0.11: no INSTANT ADD COLUMN. Every ADD COLUMN rebuilds the table INPLACE.',
        '8.0.12 to 8.0.28: INSTANT only without FIRST / AFTER.',
        '8.0.29+: INSTANT at any position, up to 64 row versions per table (255 from 9.1) before a rebuild is needed.',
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
    const classes = classifyMysqlOps(stmt.ops, alter.table, ctx.version, ctx.history);
    const atEnd = classifyMysqlOps(stmt.ops.map((op) => (op.op === 'add_column' ? { ...op, position: undefined } : op) as DdlOp), alter.table, ctx.version, ctx.history);
    const ranges = stmt.ops.flatMap((o) => (o.op === 'add_column' && o.positionRange ? [o.positionRange] : []));
    return stmt.ops.flatMap((op, i): Finding[] => {
      // Where the action copies the table anyway, the position is not the problem.
      if (op.op !== 'add_column' || !op.position || classes[i] !== 'online-rebuild' || ctx.reported.has(op.offset)) return [];
      // Nor where the end of the table would be worse, next to a virtual column that then moves.
      if (atEnd[i] === 'copy') return [];
      // Nor where the table is rebuilt for another reason as well.
      if (atEnd[i] === 'online-rebuild' && atLeast(ctx.version, 8, 0, 12)) return [];
      const clause = bestAddColumnClause(ctx);
      const keep = clauseGuide(stmt, ctx, INPLACE, []).sql;
      return [
        {
          offset: op.offset,
          table: op.table,
          ...(rejected ? { severity: 'error' as const } : {}),
          message: `ADD COLUMN ${displayName(op.column)} ... ${op.position} ${rejected ? 'cannot use ALGORITHM=INSTANT' : `rebuilds table ${displayName(op.table)}`} on ${versionLabel(ctx)}.`,
          reason: rejected
            ? 'Before 8.0.29, INSTANT can only add a column at the end of the table. MySQL rejects this statement.'
            : 'Before 8.0.29, INSTANT can only add a column at the end of the table, so MySQL falls back to an INPLACE rebuild of the whole table.',
          lockImpact: rejected ? REJECTED_IMPACT : ONLINE_REBUILD_IMPACT,
          safeRewriteGuide: {
            summary: `Drop ${op.position} and add the column at the end. Column order has no effect on queries that name their columns.`,
            ...clauseGuide(
              stmt,
              ctx,
              clause,
              [
                ...(clause === INPLACE ? ['Before 8.0.12 every ADD COLUMN rebuilds the table. This one stays online.'] : []),
                keep ? `If the position is required, accept the online rebuild explicitly: ${keep}` : `If the position is required, accept the online rebuild explicitly with ${INPLACE}.`,
                'Upgrading to 8.0.30 or later makes any position INSTANT.',
              ],
              ranges,
            ),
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
  severity: 'warning',
  docs: {
    mysql: {
      title: 'DROP COLUMN rebuilds the table before 8.0.29, or when the column is indexed',
      why: 'DROP COLUMN only became INSTANT in MySQL 8.0.29. Earlier releases rebuild the whole table INPLACE. Writes continue, but the rebuild needs disk space for a second copy and makes replicas lag.',
      versionNotes: ['Before 8.0.29: INPLACE rebuild.', 'A column that is part of an index needs the rebuild in every version.', '8.0.29+: INSTANT by default, up to 64 row versions per table (255 from 9.1) before a rebuild is needed.'],
      unsafe: 'ALTER TABLE users DROP COLUMN legacy_flag; -- on 8.0.28',
      safe: 'ALTER TABLE users DROP COLUMN legacy_flag, ALGORITHM=INPLACE, LOCK=NONE; -- or gh-ost / pt-online-schema-change',
      references: [ONLINE_DDL, 'https://github.com/github/gh-ost'],
    },
  },
  check(stmt, ctx) {
    const alter = alterOf(stmt, ctx);
    if (!alter || alter.clause.algorithm === 'INPLACE') return [];
    const rejected = alter.clause.algorithm === 'INSTANT';
    const classes = classifyMysqlOps(stmt.ops, alter.table, ctx.version, ctx.history);
    const recent = atLeast(ctx.version, 8, 0, 29);
    return stmt.ops.flatMap((op, i): Finding[] => {
      if (op.op !== 'drop_column' || classes[i] !== 'online-rebuild') return [];
      const indexed = ctx.history.indexesOn(op.table, op.column).length > 0;
      // On new versions the rebuild has another cause, which the general rule explains.
      if (recent && !indexed) return [];
      const cause = recent
        ? 'INSTANT cannot drop a column that is part of an index'
        : 'INSTANT DROP COLUMN needs MySQL 8.0.29';
      return [
        {
          offset: op.offset,
          table: op.table,
          ...(rejected ? { severity: 'error' as const } : {}),
          message: `DROP COLUMN ${displayName(op.column)} ${rejected ? 'cannot use ALGORITHM=INSTANT' : `rebuilds table ${displayName(op.table)}`} on ${versionLabel(ctx)}.`,
          reason: `${cause}. ${rejected ? 'This server rejects the statement.' : 'MySQL rebuilds the whole table instead.'}`,
          lockImpact: rejected ? REJECTED_IMPACT : ONLINE_REBUILD_IMPACT,
          safeRewriteGuide: {
            summary: 'Accept an online rebuild explicitly for small tables. Use an online schema change tool for large ones.',
            ...clauseGuide(stmt, ctx, INPLACE, [
              'First deploy code that no longer reads or writes the column.',
              `Large table or lag-sensitive replicas: ${ghOst(op.table, `DROP COLUMN ${quoteName(op.column, 'mysql').replaceAll('`', '')}`)}.`,
              recent
                ? 'Or drop the index first, in its own statement. The column can then be dropped with ALGORITHM=INSTANT.'
                : 'Or postpone the drop until the server runs 8.0.30 or later, where it is INSTANT.',
            ]),
          },
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 13

export const instantDdlBug: Rule = {
  id: 'mysql/instant-ddl-bug',
  dialects: ['mysql'],
  severity: 'error',
  docs: {
    mysql: {
      title: 'MySQL 8.0.29 can corrupt tables with INSTANT ADD or DROP COLUMN',
      why: 'Oracle withdrew 8.0.29 because of a critical issue: rows of InnoDB tables with added columns could be read incorrectly. INSTANT is the default algorithm, so a plain ADD COLUMN is enough to trigger it.',
      versionNotes: ['Only 8.0.29 is affected. The release notes say to upgrade to 8.0.30.', 'Percona XtraBackup refuses to back up such tables on 8.0.29.'],
      unsafe: 'ALTER TABLE users ADD COLUMN nickname VARCHAR(50); -- on 8.0.29',
      safe: 'ALTER TABLE users ADD COLUMN nickname VARCHAR(50), ALGORITHM=INPLACE, LOCK=NONE;',
      references: [
        'https://dev.mysql.com/doc/relnotes/mysql/8.0/en/news-8-0-29.html',
        'https://docs.percona.com/percona-xtrabackup/8.0/error-message-instant.html',
      ],
    },
  },
  check(stmt, ctx) {
    const alter = alterOf(stmt, ctx);
    if (!alter || !hasInstantBug(ctx) || /^(INPLACE|COPY)$/.test(alter.clause.algorithm ?? '')) return [];
    // MySQL rejects this combination, which mysql/missing-lock-clause reports.
    if (alter.clause.algorithm === 'INSTANT' && alter.clause.lock && alter.clause.lock !== 'DEFAULT') return [];
    const classes = classifyMysqlOps(stmt.ops, alter.table, ctx.version, ctx.history);
    if (worst(classes) !== 'instant') return [];
    const at = stmt.ops.findIndex((op, i) => classes[i] === 'instant' && (op.op === 'add_column' || op.op === 'drop_column'));
    const op = stmt.ops[at];
    if (!op) return [];
    const rebuild = ['Check tables that already have instantly added columns: rebuild them with ALTER TABLE ... FORCE after the upgrade.'];
    const inplace = !blocksWrites(worst(classifyMysqlOps(stmt.ops, alter.table, ctx.version, ctx.history, 'INPLACE')));
    return [
      {
        offset: op.offset,
        table: alter.table,
        message: `This change on ${displayName(alter.table)} uses INSTANT, which can corrupt data on MySQL 8.0.29.`,
        reason: 'Oracle withdrew 8.0.29 because rows of tables with instantly added or dropped columns could be read incorrectly.',
        lockImpact: { level: 'METADATA_ONLY', blocksReads: false, blocksWrites: false, tableRewrite: false, summary: 'No lock beyond a short metadata lock. The risk is data corruption.' },
        safeRewriteGuide: {
          summary: `Upgrade to 8.0.30 or later first.${inplace ? ' Until then rebuild the table online instead.' : ''}`,
          ...(inplace
            ? clauseGuide(stmt, ctx, INPLACE, rebuild)
            : { steps: ['Until then use gh-ost or pt-online-schema-change. MySQL cannot combine this change with a virtual column or functional index and ALGORITHM=INPLACE.', ...rebuild] }),
        },
      },
    ];
  },
};

// ------------------------------------------------------------------ 4

const BLOCKING_LABEL: Partial<Record<MysqlDdlClass, string>> = {
  shared: 'ALGORITHM=INPLACE with LOCK=SHARED, which blocks writes',
  copy: 'ALGORITHM=COPY, which blocks writes',
};

const FALLBACK_IMPACT: LockImpact = {
  level: 'METADATA_ONLY',
  blocksReads: false,
  blocksWrites: false,
  tableRewrite: false,
  summary: 'Online on this version. Without a clause, MySQL may still pick a table copy when something about the table rules out the online path.',
};
const UNKNOWN_FALLBACK_IMPACT: LockImpact = {
  level: 'UNKNOWN',
  blocksReads: false,
  blocksWrites: true,
  tableRewrite: 'possible',
  summary: 'If the online path is not available for this change, MySQL silently copies the table and blocks writes.',
};

export const missingLockClause: Rule = {
  id: 'mysql/missing-lock-clause',
  dialects: ['mysql'],
  severity: 'warning',
  migrationOnly: true,
  docs: {
    mysql: {
      title: 'A table change that blocks writes, or has no clause that rules this out',
      why: 'Without ALGORITHM / LOCK, MySQL silently falls back from INSTANT to INPLACE to COPY. A FULLTEXT index, ROW_FORMAT=COMPRESSED or too many row versions are enough to turn an instant change into a rebuild. With an explicit clause MySQL returns an error instead of locking the table.',
      versionNotes: [
        'Error: the change blocks writes, or MySQL rejects the clause. Warning: it rebuilds the table online, or the outcome is not known. Info: it is online, and a clause would guarantee it.',
        'ALGORITHM=INSTANT needs 8.0.12+ and cannot be combined with LOCK=NONE, SHARED or EXCLUSIVE (error 1221).',
        'ALGORITHM=INPLACE alone can still take LOCK=SHARED, so add LOCK=NONE.',
        'Foreign keys can only be added INPLACE while foreign_key_checks is OFF.',
        'FULLTEXT, SPATIAL and functional indexes block writes while they are built. A table with a FULLTEXT index cannot be rebuilt in place at all.',
      ],
      unsafe: 'ALTER TABLE users ADD FULLTEXT INDEX idx_bio (bio);',
      safe: 'ALTER TABLE users ADD INDEX idx_email (email), ALGORITHM=INPLACE, LOCK=NONE;',
      references: [ALTER_DOC, ONLINE_DDL],
    },
  },
  check(stmt, ctx) {
    const alter = alterOf(stmt, ctx);
    if (!alter) return [];
    const classes = classifyMysqlOps(stmt.ops, alter.table, ctx.version, ctx.history, alter.clause.algorithm).map((cls, i) => {
      const op = stmt.ops[i]!;
      return op.op === 'mysql_other' && op.label === 'ADD FOREIGN KEY' && !ctx.foreignKeyChecks ? 'online' : cls;
    });
    // What another rule already explains needs no second finding, unless something worse is left.
    const left = classes.filter((_, i) => !ctx.reported.has(stmt.ops[i]!.offset));
    if (left.length < classes.length && !blocksWrites(worst(left))) return [];
    const cls = worst(classes);
    const { algorithm, lock } = alter.clause;
    const table = displayName(alter.table);
    const what = alter.style === 'alter' ? 'ALTER TABLE' : alter.style === 'optimize' ? 'OPTIMIZE TABLE' : 'This index change';
    const offset = stmt.ops[classes.indexOf(cls)]?.offset ?? stmt.offset;
    const find = (severity: Finding['severity'] & string, message: string, reason: string, lockImpact: LockImpact): Finding[] => [
      { offset, table: alter.table, severity, message, reason, lockImpact, safeRewriteGuide: clauseFix(stmt, ctx, cls) },
    ];

    // A rename alone is always instant, but MySQL accepts no weaker lock for it.
    if ((lock === 'NONE' || lock === 'SHARED') && algorithm !== 'INSTANT' && stmt.ops.every((op) => op.op === 'rename_table')) {
      const sql = stmt.ops.flatMap((op) => (op.op === 'rename_table' ? [`ALTER TABLE ${quoteName(op.from, 'mysql')} RENAME TO ${quoteName(op.to, 'mysql')};`] : [])).join('\n');
      return [
        {
          ...find('error', `RENAME TO cannot be combined with LOCK=${lock}.`, 'MySQL rejects this combination with error 1845. The rename only needs a short metadata lock.', REJECTED_IMPACT)[0]!,
          safeRewriteGuide: { summary: 'Leave out the ALGORITHM and LOCK clauses.', steps: [RUN_SQL], sql },
        },
      ];
    }
    if (algorithm === 'INSTANT') {
      const truncates = stmt.ops.every((op) => op.op === 'drop_data' || (op.op === 'mysql_other' && op.label === 'TRUNCATE PARTITION'));
      if (lock && lock !== 'DEFAULT' && !truncates) {
        return find(
          'error',
          `ALGORITHM=INSTANT cannot be combined with LOCK=${lock}.`,
          'MySQL rejects this combination with error 1221. INSTANT already takes no table lock.',
          REJECTED_IMPACT,
        );
      }
      if (atLeast(ctx.version, 8, 0, 12) && (cls === 'metadata' || cls === 'instant' || classes.includes('unknown'))) return [];
      return find(
        'error',
        `${what} on ${table} cannot run with ALGORITHM=INSTANT on ${versionLabel(ctx)}.`,
        'At least one action is not supported by INSTANT, so MySQL rejects the statement.',
        REJECTED_IMPACT,
      );
    }
    if (cls === 'metadata' || cls === 'metadata-inplace') return [];

    const unverified = stmt.ops.some((op) => op.op === 'mysql_other' && op.foreignKey) && !ctx.foreignKeyChecks;
    const blocks = blocksWrites(cls);
    const blockingImpact: LockImpact = {
      ...COPY_IMPACT,
      tableRewrite: cls === 'copy' ? true : 'possible',
      summary: `MySQL uses ${BLOCKING_LABEL[cls] ?? 'a lock that blocks writes'}.`,
    };
    if (unverified && !blocks) {
      return [
        {
          ...find('info', `The new foreign key on ${table} is not checked against existing rows.`, 'foreign_key_checks is OFF, so MySQL accepts rows that point to nothing, now and later.', { ...FALLBACK_IMPACT, summary: 'Online with ALGORITHM=INPLACE, LOCK=NONE. The risk is wrong data, not a lock.' })[0]!,
          acknowledged: true,
          safeRewriteGuide: { summary: 'Look for orphaned rows before and after the migration.', steps: orphanSteps(stmt) },
        },
      ];
    }
    if (lock === 'NONE' || (algorithm === 'INPLACE' && cls === 'copy')) {
      // The action that blocks may be another one than the one that was reported.
      if (!blocks || stmt.ops.some((op, i) => blocksWrites(classes[i]!) && ctx.reported.has(op.offset))) return [];
      return find(
        'error',
        `${what} on ${table} cannot run with ${lock === 'NONE' ? 'LOCK=NONE' : 'ALGORITHM=INPLACE'}.`,
        `At least one action needs ${BLOCKING_LABEL[cls]}, so MySQL rejects the statement.`,
        REJECTED_IMPACT,
      );
    }
    const asksForLock = lock === 'SHARED' || lock === 'EXCLUSIVE' || algorithm === 'COPY';
    // A write lock that cannot be avoided and is spelled out is not a silent fallback.
    if (blocks && asksForLock) {
      return [
        {
          ...find('info', `${what} on ${table} blocks writes until it finishes, and its clause accepts that.`, 'MySQL cannot make this change online. The clause documents the lock, but does not make it shorter.', blockingImpact)[0]!,
          acknowledged: true,
          safeRewriteGuide: {
            summary: 'Nothing is left to change here. A person has to agree to the write lock and pick the time.',
            steps: ['Run it in a maintenance window, or on a small table.', 'On a large table use gh-ost or pt-online-schema-change instead.'],
          },
        },
      ];
    }
    if (asksForLock) {
      return find(
        'error',
        `${what} asks MySQL to block writes on ${table}.`,
        'The change can run online, but the given ALGORITHM / LOCK clause blocks writes for its whole duration.',
        COPY_IMPACT,
      );
    }
    if (blocks) {
      return find(
        'error',
        `${what} on ${table} blocks writes until it finishes.`,
        blockingReason(stmt, classes, ctx) ?? `This change needs ${BLOCKING_LABEL[cls]}, and nothing in the statement says so.`,
        blockingImpact,
      );
    }
    if (cls === 'online-rebuild') {
      return find(
        'warning',
        `${what} rebuilds table ${table}.`,
        rebuildReason(alter.table, ctx) ?? 'The rebuild runs online, but it copies every row in the background.',
        ONLINE_REBUILD_IMPACT,
      );
    }
    if (cls === 'unknown') {
      return find(
        'warning',
        `${what} on ${table} has no clause that guarantees an online change.`,
        'The previous definition is not visible here. MySQL silently copies the table when the change is not compatible.',
        UNKNOWN_FALLBACK_IMPACT,
      );
    }
    const [hint] = find(
      'info',
      `${what} on ${table} has no clause that guarantees an online change.`,
      algorithm === 'INPLACE'
        ? 'ALGORITHM=INPLACE without LOCK=NONE still allows MySQL to block writes.'
        : 'The change is online on this version. A clause makes MySQL fail instead of locking the table if that is not true for this table.',
      FALLBACK_IMPACT,
    );
    return [{ ...hint!, merge: hint!.safeRewriteGuide.summary }];
  },
};

/** Why a change that is usually online is not online for this table. */
function blockingReason(stmt: Statement, classes: MysqlDdlClass[], ctx: RuleContext): string | undefined {
  const at = classes.findIndex(blocksWrites);
  const op = stmt.ops[at];
  if (!op) return undefined;
  if (op.op === 'add_column' && op.expressionDefault) {
    return 'DEFAULT (expression) has to be computed for every row, which needs ALGORITHM=COPY.';
  }
  if (op.op === 'mysql_other' && op.index?.functional) {
    return 'An index on an expression adds a hidden column, and MySQL blocks writes while it builds the index.';
  }
  const alone = classifyMysqlOp(op, ctx.version, ctx.history);
  if (blocksWrites(alone)) return undefined;
  const fulltext = ctx.history.table(stmt.mysqlAlter!.table)?.indexes.some((i) => i.kind === 'fulltext');
  return fulltext
    ? 'The table has a FULLTEXT index. InnoDB cannot rebuild such a table in place, so MySQL uses ALGORITHM=COPY and blocks writes.'
    : 'The combination of these actions needs a write lock. In separate statements they would not.';
}

function rebuildReason(table: string, ctx: RuleContext): string | undefined {
  const info = ctx.history.table(table);
  const limit = rowVersionLimit(ctx.version);
  if (limit !== undefined && info && info.rowVersions >= limit) {
    return `The table already has ${info.rowVersions} instant ADD / DROP COLUMN changes. This version allows ${limit} before it needs a rebuild.`;
  }
  return info?.compressed ? 'INSTANT is not available for ROW_FORMAT=COMPRESSED, so MySQL rebuilds the table.' : undefined;
}

/** MySQL does not validate existing rows while foreign_key_checks is OFF. */
function orphanSteps(stmt: Statement): string[] {
  const child = quoteName(stmt.mysqlAlter!.table, 'mysql');
  return stmt.ops.flatMap((op) => {
    if (op.op !== 'mysql_other' || !op.foreignKey) return [];
    const { columns, table, references } = op.foreignKey;
    const mine = columns.map((c) => `c.${quoteName(c, 'mysql')}`);
    const theirs = columns.map((c, i) => `p.${quoteName(references[i] ?? c, 'mysql')}`);
    const on = mine.map((c, i) => `${c} = ${theirs[i]}`).join(' AND ');
    const filled = mine.map((c) => `${c} IS NOT NULL`).join(' AND ');
    return [
      `Find orphaned rows first, because MySQL does not validate existing rows in this mode. This has to return 0: SELECT COUNT(*) FROM ${child} c LEFT JOIN ${quoteName(table, 'mysql')} p ON ${on} WHERE ${filled} AND ${theirs[0]} IS NULL;`,
    ];
  });
}

function clauseFix(stmt: Statement, ctx: RuleContext, cls: MysqlDdlClass): SafeRewriteGuide {
  const { table } = stmt.mysqlAlter!;
  const has = (label: string): boolean => stmt.ops.some((op) => op.op === 'mysql_other' && op.label === label);
  if (has('ADD FOREIGN KEY')) {
    const { sql, step } = withClause(stmt, INPLACE);
    const checks = (value: string): string => `SET SESSION foreign_key_checks = ${value};`;
    return {
      summary: 'Add the foreign key INPLACE with foreign_key_checks off, after checking the data yourself.',
      steps: [
        ...orphanSteps(stmt),
        ...(sql ? ['Run the statements in sql in one session.'] : [`In one session: ${checks('OFF')}`, step, `Then: ${checks('ON')}`]),
      ],
      ...(sql ? { sql: `${checks('OFF')}\n${sql}\n${checks('ON')}` } : {}),
    };
  }
  if (cls === 'copy') {
    const expression = stmt.ops.some((op) => op.op === 'add_column' && op.expressionDefault);
    return {
      summary: expression
        ? 'Add the column without a default, set the default separately, then fill existing rows in batches.'
        : 'MySQL cannot make this change online. Use an online schema change tool, or schedule it and say so explicitly.',
      steps: [
        ...(expression
          ? ['ADD COLUMN without DEFAULT is INSTANT. ALTER COLUMN ... SET DEFAULT (expression) is INSTANT too and only affects new rows.', 'Fill the existing rows with UPDATE in primary-key ranges.']
          : [`Large table: ${ghOst(table, '<the same actions>')}.`]),
        ...(stmt.ops.some((op) => op.op === 'add_column' && op.type?.generated === 'STORED') ? ['A VIRTUAL generated column can be added without a table copy.'] : []),
        accept(stmt, 'ALGORITHM=COPY, LOCK=SHARED'),
      ],
    };
  }
  if (cls === 'shared') {
    return {
      summary: 'This change blocks writes in every MySQL version. Schedule it and say so explicitly, or use an online schema change tool.',
      steps: ['On a large table use gh-ost or pt-online-schema-change.', accept(stmt, 'ALGORITHM=INPLACE, LOCK=SHARED')],
    };
  }
  const instant = (cls === 'instant' || cls === 'metadata') && bestAddColumnClause(ctx) !== INPLACE;
  return {
    summary: `Add ${instant ? 'ALGORITHM=INSTANT' : INPLACE}, so MySQL fails fast instead of silently locking the table.`,
    ...clauseGuide(stmt, ctx, instant ? 'ALGORITHM=INSTANT' : INPLACE, [
      instant
        ? `If MySQL rejects INSTANT for this table, retry with ${INPLACE}, which rebuilds the table online.`
        : 'If MySQL rejects it, the change needs a table copy: use gh-ost or pt-online-schema-change.',
    ]),
  };
}

/** Not offered as sql, because it is the same change with the same lock. */
function accept(stmt: Statement, clause: string): string {
  const written = stmt.mysqlAlter!.style === 'index' ? clause.replace(', ', ' ') : clause;
  return `Small table, or a maintenance window that a person agreed to: keep the statement and give it the clause ${written}. It blocks writes just the same, and the verdict becomes "acknowledged".`;
}
