import type { ColumnType, LockImpact } from '../types.js';
import { displayName, quoteName, renderType, shortSql } from '../sql-text.js';
import type { Finding, Rule } from './types.js';

const EXPLICIT_LOCKING = 'https://www.postgresql.org/docs/current/explicit-locking.html';
const ALTER_DOC = 'https://www.postgresql.org/docs/current/sql-altertable.html';
const TIMEOUT = "SET lock_timeout = '5s';";

const q = (name: string): string => quoteName(name, 'postgres');
const constraintName = (table: string, column: string): string =>
  q(`${table.split('.').at(-1)}_${column}_not_null`.slice(0, 63));

// ------------------------------------------------------------------ 5

export const requireConcurrentIndex: Rule = {
  id: 'pg/require-concurrent-index',
  dialects: ['postgres'],
  severity: 'error',
  docs: {
    postgres: {
      title: 'CREATE INDEX and DROP INDEX need CONCURRENTLY',
      why: 'CREATE INDEX holds a SHARE lock that blocks every write until the index is built. DROP INDEX takes ACCESS EXCLUSIVE on the table, which also blocks reads. CONCURRENTLY avoids both.',
      versionNotes: [
        'Applies to every supported release.',
        'CONCURRENTLY cannot run inside a transaction block. Turn off the transaction wrapper of the migration tool for that file.',
        'A failed concurrent build leaves an INVALID index behind. Drop it and try again.',
        'Partitioned tables do not support CREATE INDEX CONCURRENTLY: create it ON ONLY the parent, build it concurrently on each partition and attach them.',
      ],
      unsafe: 'CREATE INDEX idx_users_email ON users (email);',
      safe: 'CREATE INDEX CONCURRENTLY idx_users_email ON users (email);',
      references: ['https://www.postgresql.org/docs/current/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY', EXPLICIT_LOCKING],
    },
  },
  check(stmt, ctx) {
    const transactionNote = ctx.inTransaction
      ? 'Move it out of the BEGIN ... COMMIT block, because CONCURRENTLY fails inside a transaction.'
      : 'Run it outside a transaction. Most migration tools need a per-file switch for that.';
    return stmt.ops.flatMap((op): Finding[] => {
      if (op.op === 'create_index' && !op.concurrently && !ctx.isNewTable(op.table)) {
        const sql = shortSql(`${stmt.maskedText.replace(/\bINDEX\b/i, 'INDEX CONCURRENTLY')};`);
        return [
          {
            offset: op.offset,
            message: `CREATE INDEX on ${displayName(op.table)} blocks writes until the index is built.`,
            reason: 'Without CONCURRENTLY, PostgreSQL holds a SHARE lock on the table for the whole build.',
            lockImpact: {
              level: 'SHARE',
              blocksReads: false,
              blocksWrites: true,
              tableRewrite: false,
              summary: 'SHARE lock: reads continue, INSERT / UPDATE / DELETE wait for the whole index build.',
            },
            safeRewriteGuide: {
              summary: 'Build the index with CONCURRENTLY, in its own migration file.',
              steps: [
                transactionNote,
                'If the build fails, drop the INVALID index with DROP INDEX CONCURRENTLY and run it again.',
              ],
              ...(sql ? { sql } : {}),
            },
          },
        ];
      }
      if (op.op === 'drop_index' && !op.concurrently && !op.names.every((n) => ctx.isNewIndex(n))) {
        return [
          {
            offset: op.offset,
            message: `DROP INDEX ${op.names.map(displayName).join(', ')} blocks reads and writes on its table.`,
            reason: 'Without CONCURRENTLY, PostgreSQL takes ACCESS EXCLUSIVE on the table and queues every other query behind it.',
            lockImpact: {
              level: 'ACCESS EXCLUSIVE',
              blocksReads: true,
              blocksWrites: true,
              tableRewrite: false,
              summary: 'ACCESS EXCLUSIVE lock: short once granted, but every query waits while it is queued behind a long transaction.',
            },
            safeRewriteGuide: {
              summary: 'Drop the index with CONCURRENTLY, one index per statement.',
              steps: [transactionNote],
              sql: op.names.map((n) => `DROP INDEX CONCURRENTLY IF EXISTS ${q(n)};`).join('\n'),
            },
          },
        ];
      }
      return [];
    });
  },
};

// ------------------------------------------------------------------ 6

export const missingLockTimeout: Rule = {
  id: 'pg/missing-lock-timeout',
  dialects: ['postgres'],
  severity: 'warning',
  migrationOnly: true,
  docs: {
    postgres: {
      title: 'Blocking DDL without lock_timeout can take the application down',
      why: 'A statement that waits for ACCESS EXCLUSIVE blocks every query that arrives after it, even plain SELECTs. One long-running transaction is then enough to exhaust the connection pool. With lock_timeout the migration gives up and can be retried.',
      versionNotes: ['Applies to every supported release.', 'SET LOCAL only works inside a transaction block.', 'lock_timeout = 0 disables the timeout.'],
      unsafe: 'ALTER TABLE users ADD COLUMN nickname text;',
      safe: `${TIMEOUT}\nALTER TABLE users ADD COLUMN nickname text;`,
      references: ['https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-LOCK-TIMEOUT', EXPLICIT_LOCKING],
    },
  },
  check(stmt, ctx) {
    if (ctx.lockTimeoutSet) return [];
    const blocking = stmt.locks.filter(
      (l) => (l.lock === 'ACCESS EXCLUSIVE' || l.lock === 'SHARE ROW EXCLUSIVE') && !ctx.isNewTable(l.table),
    );
    const first = blocking.find((l) => l.lock === 'ACCESS EXCLUSIVE') ?? blocking[0];
    if (!first || ctx.isSuppressed(stmt.offset)) return [];
    // One SET fixes the whole file, so one finding is enough.
    if (ctx.memo.has('reported')) return [];
    ctx.memo.set('reported', true);
    const exclusive = first.lock === 'ACCESS EXCLUSIVE';
    return [
      {
        offset: stmt.offset,
        message: `${first.what} on ${displayName(first.table)} waits for a ${first.lock} lock without lock_timeout.`,
        reason: `While it waits, every later ${exclusive ? 'query' : 'write'} on the table queues behind it. Later statements in this file have the same problem and need no separate fix.`,
        lockImpact: {
          level: first.lock === 'ACCESS EXCLUSIVE' ? 'ACCESS EXCLUSIVE' : 'SHARE ROW EXCLUSIVE',
          blocksReads: exclusive,
          blocksWrites: true,
          tableRewrite: 'possible',
          summary: `${first.lock} lock. Without a timeout, the wait for it is unbounded.`,
        },
        safeRewriteGuide: {
          summary: 'Set lock_timeout before the first blocking statement and retry the migration when it times out.',
          steps: [
            `Put ${TIMEOUT} at the top of the file (SET LOCAL when the file opens its own transaction).`,
            'Retry with a pause after "canceling statement due to lock timeout".',
          ],
          // The body of a DO block is one string literal, and masking it leaves nothing to show.
          sql: [TIMEOUT, /^DO\b/i.test(stmt.maskedText) ? undefined : shortSql(`${stmt.maskedText};`)].filter(Boolean).join('\n'),
        },
      },
    ];
  },
};

// ------------------------------------------------------------------ 7

export const notNullWithoutNotValid: Rule = {
  id: 'pg/not-null-without-not-valid',
  dialects: ['postgres'],
  severity: 'error',
  docs: {
    postgres: {
      title: 'SET NOT NULL scans the whole table under ACCESS EXCLUSIVE',
      why: 'SET NOT NULL checks every row while it holds the strongest lock, so nothing can read or write the table. A CHECK constraint that is added NOT VALID and validated separately moves the scan under a weak lock. SET NOT NULL then uses that proof and skips its own scan.',
      versionNotes: [
        'PostgreSQL 12+ skips the scan when a valid CHECK (col IS NOT NULL) exists.',
        'PostgreSQL 18+ can also use ADD CONSTRAINT ... NOT NULL col NOT VALID followed by VALIDATE CONSTRAINT.',
        'Run each step in its own transaction. Otherwise the lock of the first step is held during the scan.',
      ],
      unsafe: 'ALTER TABLE users ALTER COLUMN email SET NOT NULL;',
      safe: [
        'ALTER TABLE users ADD CONSTRAINT users_email_not_null CHECK (email IS NOT NULL) NOT VALID;',
        'ALTER TABLE users VALIDATE CONSTRAINT users_email_not_null;',
        'ALTER TABLE users ALTER COLUMN email SET NOT NULL;',
        'ALTER TABLE users DROP CONSTRAINT users_email_not_null;',
      ].join('\n'),
      references: [ALTER_DOC],
    },
  },
  check(stmt, ctx) {
    return stmt.ops.flatMap((op): Finding[] => {
      if (op.op !== 'set_not_null') return [];
      if (ctx.isNewTable(op.table) || ctx.history.isProvenNotNull(op.table, op.column)) return [];
      const table = q(op.table);
      const column = q(op.column);
      const name = constraintName(op.table, op.column);
      return [
        {
          offset: op.offset,
          message: `SET NOT NULL on ${displayName(op.table)}.${displayName(op.column)} scans the table while blocking all access.`,
          reason: 'No validated CHECK (column IS NOT NULL) constraint is visible before this statement, so PostgreSQL checks every row under ACCESS EXCLUSIVE.',
          lockImpact: {
            level: 'ACCESS EXCLUSIVE',
            blocksReads: true,
            blocksWrites: true,
            tableRewrite: false,
            summary: 'ACCESS EXCLUSIVE lock for a full table scan: reads and writes wait.',
          },
          safeRewriteGuide: {
            summary: 'Prove the constraint first with CHECK ... NOT VALID and VALIDATE CONSTRAINT. SET NOT NULL then skips the scan.',
            steps: [
              'Backfill NULL values in batches.',
              'Run each statement in its own transaction, ideally in separate migrations. VALIDATE only takes SHARE UPDATE EXCLUSIVE, so reads and writes continue.',
              `If the CHECK was validated in a migration outside this run, add: -- lock-lint-ignore pg/not-null-without-not-valid: validated in <migration>`,
            ],
            sql: [
              TIMEOUT,
              `ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${column} IS NOT NULL) NOT VALID;`,
              `ALTER TABLE ${table} VALIDATE CONSTRAINT ${name};`,
              `ALTER TABLE ${table} ALTER COLUMN ${column} SET NOT NULL;`,
              `ALTER TABLE ${table} DROP CONSTRAINT ${name};`,
            ].join('\n'),
          },
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 8

const REWRITE: LockImpact = {
  level: 'ACCESS EXCLUSIVE',
  blocksReads: true,
  blocksWrites: true,
  tableRewrite: true,
  summary: 'ACCESS EXCLUSIVE lock while the table and its indexes are rewritten: reads and writes wait.',
};

/** Whether the change is known to skip the rewrite. Undefined: depends on the old type. */
function skipsRewrite(from: ColumnType | undefined, to: ColumnType, hasUsing: boolean): boolean | undefined {
  const unlimitedText = (t: ColumnType): boolean => t.base === 'text' || (t.base === 'varchar' && t.args.length === 0);
  if (!from) return hasUsing || !(unlimitedText(to) || to.base === 'varchar' || to.base === 'numeric') ? false : undefined;
  if (hasUsing) return false;
  const isText = (t: ColumnType): boolean => t.base === 'text' || t.base === 'varchar';
  if (isText(from) && unlimitedText(to)) return true;
  if (from.base === 'varchar' && to.base === 'varchar' && from.args.length > 0) {
    return Number(to.args[0]) >= Number(from.args[0]);
  }
  if (from.base === 'numeric' && to.base === 'numeric') {
    if (to.args.length === 0) return true;
    const scale = (t: ColumnType): number => Number(t.args[1] ?? 0);
    return from.args.length > 0 && scale(from) === scale(to) && Number(to.args[0]) >= Number(from.args[0]);
  }
  return from.base === to.base && from.args.join() === to.args.join();
}

export const alterColumnTypeRewrite: Rule = {
  id: 'pg/alter-column-type-rewrite',
  dialects: ['postgres'],
  severity: 'error',
  docs: {
    postgres: {
      title: 'ALTER COLUMN TYPE rewrites the table under ACCESS EXCLUSIVE',
      why: 'Unless the old type is binary compatible with the new one, PostgreSQL rewrites the table and rebuilds its indexes while nothing else can read or write it.',
      versionNotes: [
        'No rewrite: growing varchar(n), varchar to text, text to varchar without a length, growing numeric precision with the same scale.',
        'timestamp to timestamptz skips the rewrite only when the session time zone is UTC (12+).',
      ],
      unsafe: 'ALTER TABLE orders ALTER COLUMN id TYPE bigint;',
      safe: [
        'ALTER TABLE orders ADD COLUMN id_new bigint;',
        '-- write to both columns, backfill in batches, then swap the names',
      ].join('\n'),
      references: [ALTER_DOC],
    },
  },
  check(stmt, ctx) {
    return stmt.ops.flatMap((op): Finding[] => {
      if (op.op !== 'change_type' || ctx.isNewTable(op.table)) return [];
      const from = ctx.history.columnType(op.table, op.column);
      const safe = skipsRewrite(from, op.type, op.hasUsing ?? false);
      if (safe) return [];
      const table = q(op.table);
      const column = q(op.column);
      const temp = q(`${op.column}_new`.slice(0, 63));
      const old = q(`${op.column}_old`.slice(0, 63));
      const type = renderType(op.type).toLowerCase();
      const certain = safe === false;
      return [
        {
          offset: op.offset,
          severity: certain ? 'error' : 'warning',
          message: `Changing ${displayName(op.table)}.${displayName(op.column)} to ${type} ${certain ? 'rewrites' : 'can rewrite'} the table while blocking all access.`,
          reason: certain
            ? 'The change is not known to be binary compatible, so PostgreSQL rewrites the table and its indexes under ACCESS EXCLUSIVE.'
            : 'The old type is not visible here. PostgreSQL skips the rewrite only from a compatible type, for example a shorter varchar(n) or a numeric with the same scale.',
          lockImpact: certain ? REWRITE : { ...REWRITE, tableRewrite: 'possible' },
          safeRewriteGuide: {
            summary: 'Add a new column, backfill it in batches, then swap the names.',
            steps: [
              `Add ${temp} and deploy code (or a trigger) that writes both columns.`,
              'Backfill in primary-key ranges, committing each batch. Cast the value where the types need it.',
              `Swap the names in one short transaction and drop ${old} in a later migration.`,
              ...(certain
                ? []
                : ['If the old type is compatible, keep the statement and add: -- lock-lint-ignore pg/alter-column-type-rewrite: <old type>']),
            ],
            sql: [
              TIMEOUT,
              `ALTER TABLE ${table} ADD COLUMN ${temp} ${type};`,
              '-- repeat for each primary-key range:',
              `UPDATE ${table} SET ${temp} = ${column}::${type} WHERE id BETWEEN 1 AND 10000;`,
              'BEGIN;',
              `ALTER TABLE ${table} RENAME COLUMN ${column} TO ${old};`,
              `ALTER TABLE ${table} RENAME COLUMN ${temp} TO ${column};`,
              'COMMIT;',
            ].join('\n'),
          },
        },
      ];
    });
  },
};
