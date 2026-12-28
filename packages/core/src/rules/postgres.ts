import { DEFAULT_MAX_LOCK_TIMEOUT, formatTimeout, setLockTimeout } from '../lock-timeout.js';
import type { ColumnType, DdlOp, LockImpact, SafeRewriteGuide, SourceRange, Statement, Runner } from '../types.js';
import { article, displayName, HIDDEN_STATEMENT, quoteName, RUN_SQL, renderTokens, renderType, tokensIn } from '../sql-text.js';
import type { Finding, Rule, RuleContext } from './types.js';

const EXPLICIT_LOCKING = 'https://www.postgresql.org/docs/current/explicit-locking.html';
const ALTER_DOC = 'https://www.postgresql.org/docs/current/sql-altertable.html';
const TIMEOUT = setLockTimeout(DEFAULT_MAX_LOCK_TIMEOUT);

const q = (name: string): string => quoteName(name, 'postgres');
/** <table>_<column>_<suffix>, within the 63 bytes that PostgreSQL keeps. */
const objectName = (table: string, column: string, suffix: string): string =>
  q(`${`${table.split('.').at(-1)}_${column}`.slice(0, 63 - suffix.length)}${suffix}`);
export const constraintName = (table: string, column: string): string => objectName(table, column, '_not_null');
const list = (columns: string[]): string => columns.map(q).join(', ');
const source = (stmt: Statement, range: SourceRange | undefined): string | undefined =>
  range && renderTokens(tokensIn(stmt.tokens, range));

type AddConstraint = Extract<DdlOp, { op: 'add_constraint' }>;

/** renderType leaves a collation out, so sql would lose it. */
const hasCollation = (stmt: Statement): boolean => stmt.tokens.some((t) => t.text === 'COLLATE');

/**
 * sql for a constraint. One that was written inside ADD COLUMN needs the column
 * first. That is only spelled out where nothing of the column gets lost.
 */
function constraintSql(op: AddConstraint, stmt: Statement, ctx: RuleContext, word: string, before: string[], after: string[]): Pick<SafeRewriteGuide, 'steps' | 'sql'> {
  const sql = [...before, ...after].join('\n');
  if (op.inlineColumn === undefined) return { steps: ['Run the statements in sql, each in its own transaction.'], sql };
  const type = stmt.ops.flatMap((o) => (o.op === 'add_column' && o.column === op.inlineColumn && o.type ? [o.type] : []))[0];
  const others = stmt.ops.some(
    (o) =>
      (o.op === 'add_constraint' && o !== op && o.inlineColumn === op.inlineColumn) ||
      (o.op === 'rewrite' && o.column === op.inlineColumn && (o.kind !== 'domain' || ctx.history.isConstrainedDomain(o.what))),
  );
  if (type && !hasCollation(stmt) && !type.hasDefault && !type.notNull && !type.generated && !type.autoIncrement && !others) {
    const add = `ALTER TABLE ${q(op.table)} ADD COLUMN ${q(op.inlineColumn)} ${renderType(type, 'postgres')};`;
    return { steps: ['Run the statements in sql, each in its own transaction.'], sql: [setLockTimeout(ctx.lockTimeoutLimit), add, ...before.filter((l) => l !== setLockTimeout(ctx.lockTimeoutLimit)), ...after].join('\n') };
  }
  return { steps: [`First add ${q(op.inlineColumn)} without ${word}, in its own statement.`, `Then run, each in its own transaction: ${sql.replaceAll('\n', ' ')}`] };
}

const FAILS: LockImpact = {
  level: 'NONE',
  blocksReads: false,
  blocksWrites: false,
  tableRewrite: false,
  summary: 'PostgreSQL rejects the statement, so nothing is locked but the migration fails.',
};

// ------------------------------------------------------------------ 5

export const requireConcurrentIndex: Rule = {
  id: 'pg/require-concurrent-index',
  dialects: ['postgres'],
  severity: 'error',
  docs: {
    postgres: {
      title: 'Building or dropping an index needs CONCURRENTLY',
      why: 'CREATE INDEX holds a SHARE lock that blocks every write until the index is built. DROP INDEX takes ACCESS EXCLUSIVE on the table, which also blocks reads. CONCURRENTLY avoids both. ADD CONSTRAINT ... UNIQUE and PRIMARY KEY build an index as well, and hold ACCESS EXCLUSIVE while they do.',
      versionNotes: [
        'Applies to every supported release.',
        'CONCURRENTLY cannot run inside a transaction block, which is reported too. Turn off the transaction wrapper of the migration tool for that file.',
        'A failed concurrent build leaves an INVALID index behind. Drop it and try again.',
        'Partitioned tables do not support CREATE INDEX CONCURRENTLY: create it ON ONLY the parent, build it concurrently on each partition and attach them.',
      ],
      unsafe: 'CREATE INDEX idx_users_email ON users (email);',
      safe: 'CREATE INDEX CONCURRENTLY idx_users_email ON users (email);',
      references: ['https://www.postgresql.org/docs/current/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY', EXPLICIT_LOCKING],
    },
  },
  check(stmt, ctx) {
    const transactionNote = ctx.runner
      ? RUNNER_NOTES[ctx.runner]
      : ctx.inTransaction
      ? 'Move it out of the BEGIN ... COMMIT block, because CONCURRENTLY fails inside a transaction.'
      : 'Run it outside a transaction. Most migration tools need a per-file switch for that.';
    const findings: Finding[] = [];
    for (const n of stmt.noTransaction) {
      if (!ctx.inTransaction && !n.insideBlock) continue;
      const where = n.insideBlock ? 'a DO block, which always runs in a transaction' : 'a transaction block';
      findings.push({
        offset: n.offset,
        message: `${n.what} cannot run inside ${n.insideBlock ? 'a DO block' : 'a transaction block'}.`,
        reason: `The statement stands in ${where}. PostgreSQL refuses it there with error 25001.`,
        lockImpact: FAILS,
        safeRewriteGuide: {
          summary: ctx.runner && ctx.runner !== 'prisma' ? 'Run the statement by hand, outside of the migration.' : 'Move the statement out of the transaction, into its own migration file.',
          steps: ctx.runner ? [...(n.insideBlock ? ['Write it as a plain statement outside of DO.'] : []), RUNNER_NOTES[ctx.runner]] : [
            n.insideBlock ? 'Write it as a plain statement outside of DO.' : ctx.assumedTransaction ? 'Move it into a file of its own.' : 'Remove BEGIN and COMMIT around it, or move it to a file without them.',
            'Turn off the transaction that the migration tool opens for this file. If the tool has no comment for that, add: -- lock-lint-no-transaction',
          ],
        },
      });
    }
    return [...findings, ...stmt.ops.flatMap((op) => blockingIndex(op, stmt, ctx, transactionNote))];
  },
};

/** How to run a statement with CONCURRENTLY, which fails in a transaction. */
const RUNNER_NOTES: Record<Runner, string> = {
  prisma:
    'Put it alone in a migration of its own, without any other statement, not even SET. Prisma sends a file as one query, and PostgreSQL runs several statements in it as one transaction, where CONCURRENTLY fails.',
  'prisma-8':
    'Prisma 8 runs every migration in a transaction, where CONCURRENTLY always fails. Run it by hand before you deploy, with the same names. Prisma then skips this step, because its check after the step already holds. The linter cannot see that this was done: a person has to confirm it.',
  drizzle:
    'Drizzle runs every migration in a transaction, where CONCURRENTLY always fails. Run it by hand before you deploy, and write the statement with IF NOT EXISTS (or IF EXISTS) in the migration, so that it does nothing there. The linter cannot see that this was done: a person has to confirm it.',
};
const RUNNER_REASONS: Record<Runner, string> = {
  prisma: 'Prisma sends the file as one query',
  'prisma-8': 'Prisma 8 opens it',
  drizzle: 'Drizzle opens it',
};

function blockingIndex(op: DdlOp, stmt: Statement, ctx: RuleContext, transactionNote: string): Finding[] {
  const retry = 'If the build fails, drop the INVALID index with DROP INDEX CONCURRENTLY and run it again.';
  if (op.op === 'create_index' && !op.concurrently && !ctx.isNewTable(op.table)) {
    const at = stmt.tokens.findIndex((t) => t.text === 'INDEX');
    const head = renderTokens(stmt.tokens.slice(0, at + 1));
    const rest = head && renderTokens(stmt.tokens.slice(at + 1));
    return [
      {
        offset: op.offset,
        table: op.table,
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
          summary: `Build the index with CONCURRENTLY, ${ctx.runner && ctx.runner !== 'prisma' ? 'by hand and before you deploy the migration' : 'in its own migration file'}.`,
          steps: [rest ? RUN_SQL : `Write CREATE INDEX CONCURRENTLY instead of CREATE INDEX in ${HIDDEN_STATEMENT}.`, transactionNote, retry],
          ...(rest ? { sql: `${head} CONCURRENTLY ${rest};` } : {}),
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
  if (op.op === 'reindex') {
    const keyword = op.what === 'INDEX' || op.what === 'TABLE' || op.what === 'SCHEMA' ? op.what : undefined;
    return [
      {
        offset: op.offset,
        ...(op.what === 'TABLE' ? { table: op.name } : {}),
        message: `REINDEX ${op.what} blocks writes, and reads that need the index, until it is done.`,
        reason: 'Without CONCURRENTLY, PostgreSQL holds SHARE on the table and ACCESS EXCLUSIVE on each index while it is rebuilt.',
        lockImpact: {
          level: 'ACCESS EXCLUSIVE',
          blocksReads: true,
          blocksWrites: true,
          tableRewrite: false,
          summary: 'SHARE lock on the table and ACCESS EXCLUSIVE on its indexes for the whole rebuild.',
        },
        safeRewriteGuide: {
          summary: 'Rebuild with CONCURRENTLY.',
          steps: [transactionNote, 'If it fails, drop the leftover index that ends in _ccnew.'],
          ...(keyword ? { sql: `REINDEX ${keyword} CONCURRENTLY ${q(op.name)};` } : {}),
        },
      },
    ];
  }
  if (op.op !== 'add_constraint' || op.usingIndex || ctx.isNewTable(op.table)) return [];
  if (op.kind !== 'unique' && op.kind !== 'primary' && op.kind !== 'exclude') return [];
  const word = { unique: 'UNIQUE', primary: 'PRIMARY KEY', exclude: 'EXCLUDE' }[op.kind];
  const finding = (safeRewriteGuide: SafeRewriteGuide): Finding[] => [
    {
      offset: op.offset,
      table: op.table,
      message: `Adding ${word} to ${displayName(op.table)} builds an index while blocking all access.`,
      reason: 'ALTER TABLE holds ACCESS EXCLUSIVE while the index of the constraint is built.',
      lockImpact: {
        level: 'ACCESS EXCLUSIVE',
        blocksReads: true,
        blocksWrites: true,
        tableRewrite: false,
        summary: 'ACCESS EXCLUSIVE lock for the whole index build: reads and writes wait.',
      },
      safeRewriteGuide,
    },
  ];
  if (op.kind === 'exclude' || op.columns.length === 0) {
    return finding({
      summary: 'There is no concurrent way to add an EXCLUDE constraint. Schedule it, or enforce the rule in new tables only.',
      steps: ['Run it in a maintenance window with lock_timeout set.', 'For large tables, copy into a new table that has the constraint from the start.'],
    });
  }
  const table = q(op.table);
  const primary = op.kind === 'primary';
  const name = op.name ? q(op.name) : objectName(op.table, primary ? '' : op.columns.join('_'), primary ? 'pkey' : '_key');
  const attach = `ALTER TABLE ${table} ADD CONSTRAINT ${name} ${word} USING INDEX ${name};`;
  const build = `CREATE UNIQUE INDEX CONCURRENTLY ${name} ON ${table} (${list(op.columns)});`;
  // An existing key has to go in the same statement, and its name is not known here.
  const replaces = primary && (stmt.ops.some((o) => o.op === 'drop_constraint') || (ctx.history.table(op.table)?.indexes.some((i) => i.kind === 'primary') ?? false));
  const { steps, sql } = replaces
    ? {
        steps: [
          `Build a unique index on (${list(op.columns)}) with CREATE UNIQUE INDEX CONCURRENTLY, under a new name.`,
          `Then replace the old key in one statement: ALTER TABLE ${table} DROP CONSTRAINT <old key>, ADD CONSTRAINT <new index> PRIMARY KEY USING INDEX <new index>;`,
        ],
      }
    : constraintSql(op, stmt, ctx, word, [build], [setLockTimeout(ctx.lockTimeoutLimit), attach]);
  return finding({
    summary: 'Build the unique index with CONCURRENTLY, then attach it. The second step only takes a short lock.',
    steps: [
      ...steps,
      transactionNote,
      retry,
      ...(primary
        ? ['Every key column must already be NOT NULL. Otherwise the last step scans the table: see pg/not-null-without-not-valid.']
        : []),
    ],
    ...(sql ? { sql } : {}),
  });
}

// ------------------------------------------------------------------ 6

export const missingLockTimeout: Rule = {
  id: 'pg/missing-lock-timeout',
  dialects: ['postgres'],
  severity: 'info',
  migrationOnly: true,
  docs: {
    postgres: {
      title: 'Blocking DDL without lock_timeout can take the application down',
      why: 'A statement that waits for ACCESS EXCLUSIVE blocks every query that arrives after it, even plain SELECTs. One long-running transaction is then enough to exhaust the connection pool. With lock_timeout the migration gives up and can be retried.',
      versionNotes: ['Applies to every supported release.', 'SET LOCAL only works inside a transaction block. Without BEGIN in the file it is reported, because the migration tool may not open one.', 'lock_timeout = 0 disables the timeout.', 'A hint by default. Teams with large, busy tables can raise it to "warning" or "error" in .locklintrc.json, and lower the longest timeout that is accepted (10s): "pg/missing-lock-timeout": ["error", { "maxTimeout": "5s" }].'],
      unsafe: 'ALTER TABLE users ADD COLUMN nickname text;',
      safe: `${TIMEOUT}\nALTER TABLE users ADD COLUMN nickname text;`,
      references: ['https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-LOCK-TIMEOUT', EXPLICIT_LOCKING],
    },
  },
  check(stmt, ctx) {
    if (ctx.lockTimeoutSet === true) return [];
    const maybe = ctx.lockTimeoutSet === 'maybe';
    const blocking = stmt.locks.filter(
      (l) => (l.lock === 'ACCESS EXCLUSIVE' || l.lock === 'SHARE ROW EXCLUSIVE') && !ctx.isNewTable(l.table),
    );
    const first = blocking.find((l) => l.lock === 'ACCESS EXCLUSIVE') ?? blocking[0];
    if (!first) return [];
    // One SET fixes the whole file, so one finding is enough.
    if (ctx.memo.has('reported')) return [];
    if (!ctx.isSuppressed(stmt.offset)) ctx.memo.set('reported', true);
    const exclusive = first.lock === 'ACCESS EXCLUSIVE';
    return [
      {
        offset: stmt.offset,
        table: first.table,
        message: maybe
          ? 'SET LOCAL lock_timeout has no effect unless the migration tool opens a transaction.'
          : `${first.what} on ${displayName(first.table)} waits for ${article(first.lock)} lock without a lock_timeout of at most ${formatTimeout(ctx.lockTimeoutLimit)}.`,
        reason: `${maybe ? 'This file has no BEGIN. Outside of a transaction PostgreSQL ignores SET LOCAL. ' : ''}While it waits, every later ${exclusive ? 'query' : 'write'} on the table queues behind it. Later statements in this file have the same problem and need no separate fix.`,
        lockImpact: {
          level: first.lock === 'ACCESS EXCLUSIVE' ? 'ACCESS EXCLUSIVE' : 'SHARE ROW EXCLUSIVE',
          blocksReads: exclusive,
          blocksWrites: true,
          tableRewrite: 'possible',
          summary: `${first.lock} lock. Without a timeout, the wait for it is unbounded. The change itself can be quick.`,
        },
        safeRewriteGuide: {
          summary: 'Set lock_timeout before the first blocking statement and retry the migration when it times out.',
          steps: [
            `Put ${setLockTimeout(ctx.lockTimeoutLimit)} at the top of the file (SET LOCAL when the file opens its own transaction).`,
            'Retry with a pause after "canceling statement due to lock timeout".',
          ],
          sql: setLockTimeout(ctx.lockTimeoutLimit),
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
      if (ctx.history.columnType(op.table, op.column)?.notNull) return [];
      const table = q(op.table);
      const column = q(op.column);
      const name = constraintName(op.table, op.column);
      return [
        {
          offset: op.offset,
          table: op.table,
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
              setLockTimeout(ctx.lockTimeoutLimit),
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
      const type = renderType(op.type, 'postgres');
      const certain = safe === false;
      return [
        {
          offset: op.offset,
          table: op.table,
          severity: certain ? 'error' : 'warning',
          message: `Changing ${displayName(op.table)}.${displayName(op.column)} to ${type} ${certain ? 'rewrites' : 'can rewrite'} the table while blocking all access.`,
          reason: certain
            ? 'The change is not known to be binary compatible, so PostgreSQL rewrites the table and its indexes under ACCESS EXCLUSIVE.'
            : 'The old type is not visible here. PostgreSQL skips the rewrite only from a compatible type, for example a shorter varchar(n) or a numeric with the same scale.',
          lockImpact: certain ? REWRITE : { ...REWRITE, tableRewrite: 'possible' },
          safeRewriteGuide: expandContract(op, ctx, certain),
        },
      ];
    });
  },
};

/**
 * A new column is only equal to the old one if writes that happen during the
 * backfill reach it too, and if it gets back everything that was attached to
 * the old one. verify/type-change.mjs runs this against real servers.
 */
function expandContract(op: Extract<DdlOp, { op: 'change_type' }>, ctx: RuleContext, certain: boolean): SafeRewriteGuide {
  const table = q(op.table);
  const column = q(op.column);
  const type = renderType(op.type, 'postgres');
  const compatible = certain ? [] : ['If the old type is compatible, keep the statement and add: -- lock-lint-ignore pg/alter-column-type-rewrite: <old type>'];
  const known = ctx.history.columnType(op.table, op.column);
  const primary = ctx.history.isPrimaryKey(op.table, op.column) ?? op.column.toLowerCase() === 'id';
  if (primary || known?.autoIncrement) {
    return {
      summary: 'This column is, or looks like, the primary key. Plan the change as a project of its own. A plain column swap breaks inserts.',
      steps: [
        ...compatible,
        'Renaming columns leaves the primary key, the sequence or identity, and all foreign keys on the old column.',
        `What has to move, in this order: a synced copy of ${column}, a unique index built with CONCURRENTLY, NOT NULL, the sequence default, the primary key (ADD CONSTRAINT ... PRIMARY KEY USING INDEX), then each referencing table with its foreign key.`,
        'For a small table, a maintenance window with the original statement is simpler and safer.',
      ],
    };
  }
  const base = `${op.table.split('.').at(-1)}_${op.column}`;
  const fresh = q(`${op.column.slice(0, 59)}_new`);
  const old = q(`${op.column.slice(0, 59)}_old`);
  const sync = q(`${base.slice(0, 58)}_sync`);
  const notNull = q(`${base.slice(0, 50)}_new_not_null`);
  const indexes = ctx.history.indexesOn(op.table, op.column);
  const indexSql = indexes.map(
    (i) =>
      `CREATE ${i.kind === 'unique' ? 'UNIQUE ' : ''}INDEX CONCURRENTLY ${q(`${(i.name ?? base).slice(0, 59)}_new`)} ON ${table} (${i.columns.map((c) => (c === op.column ? fresh : q(c))).join(', ')});`,
  );
  return {
    summary: 'Sync the writes to a new column, backfill it, rebuild what the old one had, then swap the names in one transaction.',
    steps: [
      ...compatible,
      'Follow template. Fill in every <...> first, and run it outside of a transaction. The trigger keeps rows in sync that are written during the backfill.',
      'Do not skip the trigger, or the writes made during the backfill are lost at the swap.',
      known
        ? `Before the swap, ${fresh} needs the NOT NULL, DEFAULT and indexes that are in template, and by hand every foreign key, CHECK and view that uses ${column}. Partial and expression indexes need their WHERE or expression again.`
        : `The table definition is not visible here. Look at \\d ${table}: before the swap, ${fresh} needs every index, UNIQUE constraint, foreign key, CHECK, NOT NULL and DEFAULT of ${column}, and views have to be created again. If ${column} is part of the primary key, this recipe is not enough.`,
      `Drop ${old} in a later migration, once nothing reads it.`,
    ],
    template: [
      setLockTimeout(ctx.lockTimeoutLimit),
      `ALTER TABLE ${table} ADD COLUMN ${fresh} ${type};`,
      `CREATE FUNCTION ${sync}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.${fresh} := NEW.${column}; RETURN NEW; END $$;`,
      `CREATE TRIGGER ${sync} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${sync}();`,
      '-- repeat for each range up to the highest key at this point, and commit after each one:',
      `UPDATE ${table} SET ${fresh} = ${column}::${type} WHERE <primary key> BETWEEN <first id> AND <last id>;`,
      '-- must return 0:',
      `SELECT count(*) FROM ${table} WHERE ${column} IS NOT NULL AND ${fresh} IS NULL;`,
      ...(known && !known.notNull
        ? []
        : [
            ...(known ? [] : ['-- only if the old column is NOT NULL:']),
            `ALTER TABLE ${table} ADD CONSTRAINT ${notNull} CHECK (${fresh} IS NOT NULL) NOT VALID;`,
            `ALTER TABLE ${table} VALIDATE CONSTRAINT ${notNull};`,
            `ALTER TABLE ${table} ALTER COLUMN ${fresh} SET NOT NULL;`,
            `ALTER TABLE ${table} DROP CONSTRAINT ${notNull};`,
          ]),
      ...(known && !known.hasDefault ? [] : [`ALTER TABLE ${table} ALTER COLUMN ${fresh} SET DEFAULT <default of the old column>;`]),
      ...(known ? indexSql : [`CREATE INDEX CONCURRENTLY <index name> ON ${table} (<same columns, with ${fresh}>); -- for each index on the old column`]),
      'BEGIN;',
      `DROP TRIGGER ${sync} ON ${table};`,
      `DROP FUNCTION ${sync}();`,
      `ALTER TABLE ${table} ALTER COLUMN ${column} DROP NOT NULL; -- new rows no longer fill it`,
      `ALTER TABLE ${table} RENAME COLUMN ${column} TO ${old};`,
      `ALTER TABLE ${table} RENAME COLUMN ${fresh} TO ${column};`,
      'COMMIT;',
    ].join('\n'),
  };
}

// ------------------------------------------------------------------ 14

type Rewrite = Extract<DdlOp, { op: 'rewrite' }>;

export const tableRewrite: Rule = {
  id: 'pg/table-rewrite',
  dialects: ['postgres'],
  severity: 'error',
  docs: {
    postgres: {
      title: 'The statement rewrites a table while blocking reads and writes',
      why: 'ADD COLUMN is instant only when the default is the same for every row. With a volatile default, a serial or identity column, or a stored generated column, PostgreSQL writes every row again under ACCESS EXCLUSIVE. VACUUM FULL, CLUSTER, SET LOGGED / UNLOGGED, SET TABLESPACE and REFRESH MATERIALIZED VIEW do the same. lock_timeout does not help, because it only limits the wait for the lock.',
      versionNotes: [
        'Volatile: gen_random_uuid(), random(), clock_timestamp(), nextval(). Not volatile: now(), CURRENT_TIMESTAMP and constants.',
        'A function that this linter does not know is reported as a warning.',
        'PostgreSQL 18+ can add a VIRTUAL generated column without a rewrite.',
      ],
      unsafe: 'ALTER TABLE users ADD COLUMN public_id uuid DEFAULT gen_random_uuid();',
      safe: [
        'ALTER TABLE users ADD COLUMN public_id uuid;',
        'ALTER TABLE users ALTER COLUMN public_id SET DEFAULT gen_random_uuid();',
        '-- then fill the existing rows in batches',
      ].join('\n'),
      references: [ALTER_DOC, 'https://www.postgresql.org/docs/current/sql-vacuum.html', 'https://www.postgresql.org/docs/current/sql-refreshmaterializedview.html'],
    },
  },
  check(stmt, ctx) {
    return stmt.ops.flatMap((op): Finding[] => {
      if (op.op !== 'rewrite' || ctx.isNewTable(op.table)) return [];
      if (op.kind === 'domain' && !ctx.history.isConstrainedDomain(op.what)) return [];
      const unknown = op.kind === 'unknown-default';
      const added = op.column !== undefined && op.kind !== 'stored-column' ? `ADD COLUMN ${displayName(op.column)}` : undefined;
      const target = op.table ? displayName(op.table) : 'every table';
      const cause = {
        'volatile-default': 'The default is volatile: each row gets its own value, so PostgreSQL writes all rows.',
        'unknown-default': 'The default calls a function that this linter does not know. If it is volatile, PostgreSQL writes all rows.',
        sequence: 'Each existing row gets its own number, so PostgreSQL writes all rows.',
        'stored-column': 'The value is computed and stored for every existing row.',
        domain: 'The domain has a constraint, and PostgreSQL checks it by writing all rows.',
        'vacuum-full': 'VACUUM FULL copies the table into a new file.',
        cluster: 'CLUSTER copies the table in index order.',
        storage: `${op.what} copies the table into a new file.`,
        refresh: 'Without CONCURRENTLY, the view is locked for the whole query.',
      }[op.kind];
      return [
        {
          offset: op.offset,
          table: op.table,
          ...(unknown ? { severity: 'warning' as const } : {}),
          message: `${added ?? op.what} ${added ? `with ${op.kind === 'domain' ? 'a constrained domain' : op.what} ` : ''}${unknown ? 'can rewrite' : 'rewrites'} ${target} while blocking all access.`,
          reason: cause,
          lockImpact: unknown ? { ...REWRITE, tableRewrite: 'possible' } : REWRITE,
          safeRewriteGuide: rewriteGuide(op, stmt, ctx),
        },
      ];
    });
  },
};

function rewriteGuide(op: Rewrite, stmt: Statement, ctx: RuleContext): SafeRewriteGuide {
  const table = q(op.table);
  const column = q(op.column ?? '');
  const backfill = [
    `Fill the existing rows in primary-key ranges, committing each batch: UPDATE ${table} SET ${column} = DEFAULT WHERE ${column} IS NULL AND <primary key> BETWEEN <first id> AND <last id>;`,
    ...(op.notNull ? ['Then add NOT NULL as pg/not-null-without-not-valid describes.'] : []),
  ];
  const add = (type: string): string => `ALTER TABLE ${table} ADD COLUMN ${column} ${type};`;
  switch (op.kind) {
    case 'volatile-default':
    case 'unknown-default': {
      const value = hasCollation(stmt) ? undefined : source(stmt, op.defaultRange);
      const type = renderType(op.type!, 'postgres');
      return {
        summary: 'Add the column without a default, set the default for new rows, then fill the old rows in batches.',
        steps: [
          value ? RUN_SQL : `Add ${column} without DEFAULT, then set the default with ALTER COLUMN ${column} SET DEFAULT <your default>.`,
          ...backfill,
          ...(op.kind === 'unknown-default'
            ? ['If the function is STABLE or IMMUTABLE, keep the statement and add: -- lock-lint-ignore pg/table-rewrite: <function> is stable']
            : []),
        ],
        ...(value ? { sql: [setLockTimeout(ctx.lockTimeoutLimit), add(type), `ALTER TABLE ${table} ALTER COLUMN ${column} SET DEFAULT ${value};`].join('\n') } : {}),
      };
    }
    case 'sequence': {
      const integer = { smallserial: 'smallint', bigserial: 'bigint', serial: 'integer' }[op.type!.base] ?? renderType(op.type!, 'postgres');
      const sequence = objectName(op.table, op.column ?? '', '_seq');
      return {
        summary: 'Add a plain integer column, attach a sequence for new rows, then number the old rows in batches.',
        steps: [RUN_SQL, ...backfill],
        sql: [
          setLockTimeout(ctx.lockTimeoutLimit),
          add(integer),
          `CREATE SEQUENCE ${sequence} OWNED BY ${table}.${column};`,
          `ALTER TABLE ${table} ALTER COLUMN ${column} SET DEFAULT nextval('${sequence.replaceAll("'", "''")}');`,
        ].join('\n'),
      };
    }
    case 'stored-column':
      return {
        summary: 'Use a plain column that a trigger fills, compute the value in a view, or use a VIRTUAL column on PostgreSQL 18.',
        steps: [
          'PostgreSQL 18+: GENERATED ALWAYS AS (...) VIRTUAL adds the column without a rewrite.',
          'Older versions: add a nullable column, fill it for new rows with a BEFORE INSERT OR UPDATE trigger, and backfill the old rows in batches.',
        ],
      };
    case 'domain':
      return {
        summary: 'Use the base type of the domain, and add its constraint with NOT VALID and VALIDATE CONSTRAINT.',
        steps: ['Add the column with the plain type.', 'Add the condition of the domain as a CHECK constraint, as pg/constraint-without-not-valid describes.'],
      };
    case 'refresh':
      return {
        summary: 'Refresh with CONCURRENTLY, so that the view stays readable.',
        steps: ['The view needs a unique index on plain columns that covers all rows, and must have been filled once.', 'It is slower, and only one refresh can run at a time.'],
        sql: `REFRESH MATERIALIZED VIEW CONCURRENTLY ${table};`,
      };
    case 'vacuum-full':
    case 'cluster':
      return {
        summary: 'Use pg_repack or pg_squeeze, which rebuild the table with only short locks. A plain VACUUM is often enough.',
        steps: [
          'Plain VACUUM makes the space reusable and blocks neither reads nor writes. Run it outside of a transaction.',
          `To give space back to the system: pg_repack --table=<table>${op.kind === 'cluster' ? ' --order-by=<columns>' : ''}.`,
        ],
        sql: `VACUUM (ANALYZE)${op.table ? ` ${table}` : ''};`,
      };
    case 'storage':
      return {
        summary: 'Schedule it in a maintenance window, or move the data with pg_repack.',
        steps: [
          ...(op.what === 'SET TABLESPACE' ? ['pg_repack --tablespace=<name> moves a table with only short locks.'] : []),
          'For a small table, set lock_timeout and run the statement in a quiet period.',
        ],
      };
  }
}

// ------------------------------------------------------------------ 15

export const constraintWithoutNotValid: Rule = {
  id: 'pg/constraint-without-not-valid',
  dialects: ['postgres'],
  severity: 'error',
  docs: {
    postgres: {
      title: 'ADD FOREIGN KEY or CHECK without NOT VALID checks every row under a lock',
      why: 'A new foreign key holds SHARE ROW EXCLUSIVE on both tables while all rows are compared, so writes to both of them wait. A new CHECK scans the table under ACCESS EXCLUSIVE. With NOT VALID only new rows are checked at first, and VALIDATE CONSTRAINT reads the old ones under a weak lock.',
      versionNotes: ['Applies to every supported release.', 'Foreign keys on partitioned tables accept NOT VALID from PostgreSQL 18.'],
      unsafe: 'ALTER TABLE orders ADD CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES users (id);',
      safe: [
        'ALTER TABLE orders ADD CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;',
        'ALTER TABLE orders VALIDATE CONSTRAINT orders_user_fk;',
      ].join('\n'),
      references: [ALTER_DOC, EXPLICIT_LOCKING],
    },
  },
  check(stmt, ctx) {
    return stmt.ops.flatMap((op): Finding[] => {
      if (op.op !== 'add_constraint' || op.notValid || ctx.isNewTable(op.table)) return [];
      if (op.kind !== 'foreign' && op.kind !== 'check' && op.kind !== 'not_null') return [];
      const foreign = op.kind === 'foreign';
      const word = foreign ? 'FOREIGN KEY' : op.kind === 'check' ? 'CHECK' : 'NOT NULL';
      const table = q(op.table);
      const name = op.name ? q(op.name) : objectName(op.table, op.columns.join('_') || 'row', foreign ? '_fkey' : op.kind === 'check' ? '_check' : '_not_null');
      const written = source(stmt, op.definition);
      const definition = written && (foreign && op.inlineColumn !== undefined ? `FOREIGN KEY (${q(op.inlineColumn)}) ${written}` : written);
      const validate = `ALTER TABLE ${table} VALIDATE CONSTRAINT ${name};`;
      const guide = definition
        ? constraintSql(op, stmt, ctx, word, [setLockTimeout(ctx.lockTimeoutLimit), `ALTER TABLE ${table} ADD CONSTRAINT ${name} ${definition} NOT VALID;`], [validate])
        : {
            steps: [
              ...(op.inlineColumn !== undefined ? [`First add ${q(op.inlineColumn)} without ${word}, in its own statement.`] : []),
              `Add NOT VALID at the end of ${HIDDEN_STATEMENT}. Then run: ALTER TABLE ${table} VALIDATE CONSTRAINT <constraint name>;`,
            ],
          };
      return [
        {
          offset: op.offset,
          table: op.table,
          message: foreign
            ? `ADD FOREIGN KEY on ${displayName(op.table)} blocks writes to it and to ${displayName(op.references ?? '')} while all rows are checked.`
            : `ADD ${word} on ${displayName(op.table)} scans the table while blocking all access.`,
          reason: `Without NOT VALID, PostgreSQL checks every existing row under the lock of ALTER TABLE.`,
          lockImpact: foreign
            ? { level: 'SHARE ROW EXCLUSIVE', blocksReads: false, blocksWrites: true, tableRewrite: false, summary: 'SHARE ROW EXCLUSIVE lock on both tables for the whole check: writes wait.' }
            : { level: 'ACCESS EXCLUSIVE', blocksReads: true, blocksWrites: true, tableRewrite: false, summary: 'ACCESS EXCLUSIVE lock for a full table scan: reads and writes wait.' },
          safeRewriteGuide: {
            summary: 'Add the constraint NOT VALID, then validate it in a separate transaction.',
            steps: [
              ...guide.steps,
              'VALIDATE CONSTRAINT lets reads and writes continue. It fails when an old row breaks the rule, so clean the data first.',
            ],
            ...(guide.sql ? { sql: guide.sql } : {}),
          },
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 18

export const longLockInTransaction: Rule = {
  id: 'pg/long-lock-in-transaction',
  dialects: ['postgres'],
  severity: 'error',
  docs: {
    postgres: {
      title: 'A lock is held while slow work runs in the same transaction',
      why: 'PostgreSQL keeps every lock until COMMIT. An ALTER TABLE that is instant on its own then blocks the table for as long as the statements after it take. This undoes the benefit of NOT VALID followed by VALIDATE CONSTRAINT.',
      versionNotes: [
        'Applies to every supported release.',
        'Many migration tools wrap each file in a transaction without writing BEGIN. Set "singleTransaction": true in .locklintrc.json, or --single-transaction, so that this is taken into account.',
        'A file that opts out is recognized by the comments of goose, dbmate, sql-migrate and Atlas, or by: -- lock-lint-no-transaction',
        'A DO block is always one transaction.',
      ],
      unsafe: "SET lock_timeout = '5s';\nBEGIN;\nALTER TABLE orders ADD COLUMN total int;\nUPDATE orders SET total = price * amount WHERE total IS NULL;\nCOMMIT;",
      safe: "SET lock_timeout = '5s';\nBEGIN;\nALTER TABLE orders ADD COLUMN total int;\nCOMMIT;\nUPDATE orders SET total = price * amount WHERE id BETWEEN 1 AND 10000;",
      references: [EXPLICIT_LOCKING],
    },
  },
  check(stmt, ctx) {
    const slow = [
      ...stmt.long.map((l) => ({ ...l, certain: l.what === 'VALIDATE CONSTRAINT' })),
      ...stmt.facts.flatMap((f) => {
        if (f.fact !== 'dml') return [];
        const isKey = (c: string): boolean => ctx.history.isPrimaryKey(f.table, c) ?? c.toLowerCase() === 'id';
        if (f.where === 'present' && f.bounded?.some(isKey)) return [];
        return [{ offset: f.offset, what: f.verb, certain: f.where !== 'present' }];
      }),
    ].sort((a, b) => a.offset - b.offset);
    return slow.flatMap((s): Finding[] => {
      // Locks taken earlier in the same statement: other actions of this ALTER TABLE, or a DO block.
      const own = stmt.locks.filter((l) => (l.offset ?? 0) < s.offset && blocksWriters(l.lock) && l.what !== 'DROP TABLE' && !ctx.isNewTable(l.table));
      const held = [...ctx.heldLocks, ...own];
      const worst = held.find((l) => l.lock === 'ACCESS EXCLUSIVE') ?? held[0];
      if (!worst) return [];
      const exclusive = worst.lock === 'ACCESS EXCLUSIVE';
      const level = worst.lock as LockImpact['level'];
      const maybe = ctx.maybeTransaction && own.length === 0;
      const message = `${s.what} runs while ${worst.what} still holds its lock on ${displayName(worst.table)}.`;
      return [
        {
          offset: s.offset,
          ...(maybe && ctx.optedOut ? { acknowledged: true as const } : {}),
          severity: maybe ? 'info' : s.certain ? 'error' : 'warning',
          merge: `${worst.table}\0${worst.lock}`,
          message: maybe ? `If the migration tool runs this file in one transaction: ${message}` : message,
          reason: maybe
            ? `PostgreSQL keeps ${article(worst.lock)} lock until COMMIT. ${ctx.optedOut ? 'singleTransaction is set, but a comment in the file says that it runs without a transaction.' : 'Most migration tools open a transaction for each file. Set singleTransaction to true or false to get a definite answer.'}`
            : `All of it is one transaction${ctx.assumedTransaction && own.length === 0 ? ` (${ctx.runner ? RUNNER_REASONS[ctx.runner] : 'singleTransaction is set'})` : ''}, and PostgreSQL keeps ${article(worst.lock)} lock until COMMIT.`,
          lockImpact: {
            level,
            blocksReads: exclusive,
            blocksWrites: true,
            tableRewrite: false,
            summary: `${worst.lock} lock for as long as the transaction runs: ${exclusive ? 'reads and writes' : 'writes'} wait.`,
          },
          safeRewriteGuide: {
            summary: 'Commit after the change that takes the lock, and run the slow part in a transaction of its own.',
            steps: [
              ctx.runner === 'drizzle' && ctx.assumedTransaction
                ? `Move ${s.what} into the next migration, and deploy that one separately. Drizzle runs all migrations that are pending in one transaction.`
                : ctx.assumedTransaction || maybe ? `Move ${s.what} into the next migration file.` : `Put COMMIT before ${s.what}, or move it into the next migration file.`,
              ...(s.what === 'VALIDATE CONSTRAINT' ? [] : ['Process large tables in primary-key ranges, and commit after each one.']),
            ],
          },
        },
      ];
    });
  },
};

export const blocksWriters = (lock: string): boolean => lock === 'ACCESS EXCLUSIVE' || lock === 'SHARE ROW EXCLUSIVE' || lock === 'SHARE';
