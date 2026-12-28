import type { DdlOp, Dialect, LockImpact, Statement } from '../types.js';
import { hasNoImplicitDefault } from '../mysql-online-ddl.js';
import { setLockTimeout } from '../lock-timeout.js';
import { displayName, quoteName, renderType } from '../sql-text.js';
import { bestAddColumnClause, INPLACE } from './mysql.js';
import { constraintName } from './postgres.js';
import type { Finding, Rule, RuleContext, RuleDoc } from './types.js';

const BOTH: readonly Dialect[] = ['mysql', 'postgres'];

/** The lock is short, or another rule reports it. These two rules are about what happens afterwards. */
const SHORT_LOCK: LockImpact = {
  level: 'METADATA_ONLY',
  blocksReads: false,
  blocksWrites: false,
  tableRewrite: false,
  summary: 'This finding is not about the lock.',
};

const same = (doc: Omit<RuleDoc, 'references'>, mysql: string, postgres: string): Record<Dialect, RuleDoc> => ({
  mysql: { ...doc, references: [mysql] },
  postgres: { ...doc, references: [postgres] },
});

/** Undoing is what a down migration is for, so there it is a note. */
const inDown = (ctx: RuleContext): Partial<Finding> => (ctx.isDown ? { severity: 'info', acknowledged: true } : {});

// ------------------------------------------------------------------ 16

interface Loss {
  message: string;
  column?: boolean;
}

function lossOf(op: DdlOp, ctx: RuleContext): Loss | undefined {
  switch (op.op) {
    case 'drop_table': {
      if (op.temporary) return undefined;
      const existing = op.tables.filter((t) => !ctx.isNewTable(t));
      if (existing.length === 0) return op.cascade ? { message: `DROP TABLE ${op.tables.slice(0, 5).map(displayName).join(', ')} CASCADE also drops the views, sequences and foreign keys that depend on it.` } : undefined;
      const names = existing.slice(0, 5).map(displayName).join(', ');
      return { message: `DROP TABLE deletes ${names}${existing.length > 5 ? ` and ${existing.length - 5} more tables` : ''} and all rows.` };
    }
    case 'truncate': {
      // CASCADE also empties every table with a foreign key to it.
      const existing = op.tables.filter((t) => op.cascade || !ctx.isNewTable(t));
      if (existing.length === 0) return undefined;
      return { message: `TRUNCATE deletes all rows of ${existing.slice(0, 5).map(displayName).join(', ')}${op.cascade ? ' and of every table that refers to it' : ''}.` };
    }
    case 'drop_column':
      if (ctx.isNewTable(op.table) || ctx.isNewColumn(op.table, op.column)) {
        return op.cascade ? { message: `DROP COLUMN ${displayName(op.table)}.${displayName(op.column)} CASCADE also drops the views, sequences and foreign keys that depend on it.`, column: true } : undefined;
      }
      return { message: `DROP COLUMN deletes ${displayName(op.table)}.${displayName(op.column)} and its values.`, column: true };
    case 'drop_data':
      return { message: `${op.what} deletes ${op.name ? `${displayName(op.name)} and ` : ''}everything in it.` };
    default:
      return undefined;
  }
}

export const dataLoss: Rule = {
  id: 'sql/data-loss',
  dialects: BOTH,
  severity: 'warning',
  docs: same(
    {
      title: 'The statement deletes data for good',
      why: 'DROP TABLE, DROP COLUMN, TRUNCATE and dropping a partition, schema or database take only a short lock, but the data is gone afterwards. Code that still uses the table or column fails at once. A lock linter that calls this safe would be misread.',
      versionNotes: [
        'Applies to every version.',
        'Not reported for tables and columns that the same file created, and for temporary tables.',
        'In a down migration it is an info, because undoing is its purpose.',
      ],
      unsafe: 'DROP TABLE legacy_orders;',
      safe: '-- lock-lint-ignore sql/data-loss: unused since release 41, backup checked\nDROP TABLE legacy_orders;',
    },
    'https://dev.mysql.com/doc/refman/8.0/en/drop-table.html',
    'https://www.postgresql.org/docs/current/sql-droptable.html',
  ),
  check(stmt, ctx) {
    return stmt.ops.flatMap((op): Finding[] => {
      const loss = lossOf(op, ctx);
      if (!loss) return [];
      return [
        {
          offset: op.offset,
          ...inDown(ctx),
          message: loss.message,
          reason: 'There is no undo after the commit. Running application code that still uses it fails.',
          lockImpact: SHORT_LOCK,
          safeRewriteGuide: {
            summary: 'Ask the owner of the data first. No rewrite makes this statement harmless.',
            steps: [
              `First deploy code that no longer uses the ${loss.column ? 'column' : 'data'}, and make sure that a backup exists.`,
              'Once a person has agreed, add: -- lock-lint-ignore sql/data-loss: <who agreed, and why>',
            ],
          },
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 17

/** True when the statement, or one that follows in the same transaction, puts something else under the old name. */
function isSwap(stmt: Statement, ctx: RuleContext, frees: (op: DdlOp) => boolean): boolean {
  if (stmt.ops.some(frees)) return true;
  if (stmt.dialect !== 'postgres' || !ctx.inTransaction) return false;
  return ctx.following(3).some((s) => s.ops.some(frees));
}

const sameName = (a: string, b: string, dialect: Dialect): boolean => (dialect === 'mysql' ? a.toLowerCase() === b.toLowerCase() : a === b);

export const breakingRename: Rule = {
  id: 'sql/breaking-rename',
  dialects: BOTH,
  severity: 'warning',
  migrationOnly: true,
  docs: same(
    {
      title: 'Renaming a table or column breaks the code that is still running',
      why: 'The rename itself is instant. But during a deployment old and new application code run side by side, and one of them always uses a name that does not exist.',
      versionNotes: [
        'Applies to every version.',
        'Not reported when the same statement, or in PostgreSQL the same transaction, gives the old name to something else.',
        'In a down migration it is an info, because undoing is its purpose.',
      ],
      unsafe: 'ALTER TABLE users RENAME COLUMN name TO full_name;',
      safe: "ALTER TABLE users ADD COLUMN full_name VARCHAR(100);\n-- write both columns, backfill, move the readers, then drop the old one",
    },
    'https://dev.mysql.com/doc/refman/8.0/en/alter-table.html#alter-table-redefine-column',
    'https://www.postgresql.org/docs/current/sql-altertable.html',
  ),
  check(stmt, ctx) {
    const report = (op: DdlOp, what: string, from: string, to: string, steps: string[]): Finding[] => [
      {
        offset: op.offset,
        ...inDown(ctx),
        message: `Renaming ${what} ${from} to ${displayName(to)} breaks running code that uses the old name.`,
        reason: 'Old and new application code run at the same time during a deployment, and only one of the names exists.',
        lockImpact: SHORT_LOCK,
        safeRewriteGuide: {
          summary: 'Keep the old name working until no code uses it, or keep the name in the database and rename only in the code.',
          steps: [...steps, 'If no running code uses the old name, add: -- lock-lint-ignore sql/breaking-rename: <why it is safe>'],
        },
      },
    ];
    return stmt.ops.flatMap((op): Finding[] => {
      const renamed =
        op.op === 'rename_column' ? op.to : op.op === 'change_type' && op.newName !== undefined ? op.newName : undefined;
      if (renamed !== undefined && (op.op === 'rename_column' || op.op === 'change_type')) {
        const { table, column } = op;
        if (sameName(column, renamed, stmt.dialect) || ctx.isNewTable(table) || ctx.isNewColumn(table, column)) return [];
        const frees = (o: DdlOp): boolean =>
          (o.op === 'rename_column' && sameName(o.to, column, stmt.dialect) && o.table === table) ||
          (o.op === 'add_column' && sameName(o.column, column, stmt.dialect) && o.table === table);
        if (isSwap(stmt, ctx, frees)) return [];
        return report(op, 'column', `${displayName(table)}.${displayName(column)}`, renamed, [
          'Add the new column, write to both, fill the old rows in batches, move the readers, and drop the old column later.',
        ]);
      }
      if (op.op !== 'rename_table') return [];
      // The second half of a swap: the name was freed just before.
      const freed = (ctx.inTransaction && (ctx.memo.get('freed') as Set<string> | undefined)) || new Set<string>();
      const isFree = freed.has(op.to);
      ctx.memo.set('freed', freed.add(op.from));
      if (ctx.isNewTable(op.from) || isFree || stmt.ops.some((o) => o.op === 'rename_table' && o.from === op.to)) return [];
      if (isSwap(stmt, ctx, (o) => (o.op === 'rename_table' && o.to === op.from) || (o.op === 'create_table' && o.table === op.from))) return [];
      return report(op, 'table', displayName(op.from), op.to, [
        'Create a view with the old name right after the rename, in the same transaction where the database allows it, and drop it later.',
      ]);
    });
  },
};

// ------------------------------------------------------------------ 19

export const requiredColumnWithoutDefault: Rule = {
  id: 'sql/required-column-without-default',
  dialects: BOTH,
  severity: 'error',
  docs: {
    postgres: {
      title: 'A new NOT NULL column without a default fails when the table has rows',
      why: 'The existing rows would hold NULL, so PostgreSQL rejects the statement. On an empty development database it works, and the deployment fails. Prisma then refuses every later migration until the failed one is resolved.',
      versionNotes: [
        'Applies to every version. DEFAULT NULL counts as no default.',
        'Not reported for tables that the same file created, and for serial, identity and generated columns.',
        'Prisma writes such a statement for a required field without @default, which includes @updatedAt.',
        'Not found: a default that computes to NULL, such as nullif(1, 1), and a domain that is NOT NULL.',
      ],
      unsafe: 'ALTER TABLE users ADD COLUMN updated_at timestamptz NOT NULL;',
      safe: 'ALTER TABLE users ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();',
      references: ['https://www.postgresql.org/docs/current/sql-altertable.html'],
    },
    mysql: {
      title: 'A new NOT NULL date or spatial column without a default fails when the table has rows',
      why: "MySQL fills existing rows with an implicit default. For DATE and DATETIME that is '0000-00-00', which the default sql_mode rejects (error 1292), and spatial types have none (error 1138). On an empty development database the statement works, and the deployment fails. Prisma then refuses every later migration until the failed one is resolved.",
      versionNotes: [
        'Applies to every 8.x release. ALGORITHM=INSTANT is refused even for an empty table (error 1845).',
        "Other types, TIMESTAMP included, silently get 0 or '' in the existing rows.",
        'Not reported for tables that the same file created.',
        'Prisma writes such a statement for a required DateTime field without @default, which includes @updatedAt.',
        "Not found: a zero date as the default, a date column that is the PRIMARY KEY, and UNIQUE, where several rows get the same 0 or ''.",
      ],
      unsafe: 'ALTER TABLE users ADD COLUMN updated_at DATETIME(3) NOT NULL;',
      safe: 'ALTER TABLE users ADD COLUMN updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), ALGORITHM=INSTANT;',
      references: ['https://dev.mysql.com/doc/refman/8.0/en/data-type-defaults.html', 'https://dev.mysql.com/doc/refman/8.0/en/sql-mode.html#sqlmode_no_zero_date'],
    },
  },
  check(stmt, ctx) {
    const mysql = stmt.dialect === 'mysql';
    const moreThanType = stmt.tokens.some((t) => MORE_THAN_TYPE.test(t.text));
    return stmt.ops.flatMap((op): Finding[] => {
      if (op.op !== 'add_column' || !op.type || ctx.isNewTable(op.table)) return [];
      const { type } = op;
      const fails = mysql ? hasNoImplicitDefault(type) : type.notNull && !type.hasDefault && !type.generated && !type.autoIncrement;
      if (!fails) return [];
      const target = `${displayName(op.table)}.${displayName(op.column)}`;
      return [
        {
          offset: op.offset,
          table: op.table,
          message: `Adding ${target} as NOT NULL without a default fails when the table has rows.`,
          reason: mysql
            ? 'MySQL has no valid value for the existing rows, so it rejects the statement. Prisma then also stops every later migration.'
            : 'The existing rows would hold NULL, so PostgreSQL rejects the statement. Prisma then also stops every later migration.',
          lockImpact: { ...SHORT_LOCK, level: 'NONE', summary: 'The server rejects the statement when the table has rows, so nothing is locked but the migration fails.' },
          safeRewriteGuide: {
            summary: 'Give the column a default, or add it as nullable, fill it, and make it required last.',
            steps: [
              `If one value fits every existing row, add DEFAULT <value> to the column. ${mysql ? 'A constant or CURRENT_TIMESTAMP keeps it INSTANT.' : 'A constant or now() does not rewrite the table.'} In a Prisma schema that is @default(...), for example @default(now()) next to @updatedAt.`,
              'Otherwise follow template, with each statement in a migration or transaction of its own. Before the last step, deploy code that always writes the column.',
              ...(moreThanType ? ['template has the type only. Take over the rest of the definition, such as COLLATE, COMMENT, CHECK or REFERENCES.'] : []),
              'Only if the table is empty everywhere, add: -- lock-lint-ignore sql/required-column-without-default: <how you know that it is empty>',
            ],
            template: nullableFirst(op.table, op.column, renderType(type, stmt.dialect), stmt.dialect, ctx),
          },
        },
      ];
    });
  },
};

const MORE_THAN_TYPE = /^(?:COLLATE|COMMENT|CHARACTER|CHARSET|CHECK|REFERENCES|UNIQUE|PRIMARY|INVISIBLE|SRID)$/;

/** verify/ runs this on tables with rows. */
function nullableFirst(tableName: string, columnName: string, type: string, dialect: Dialect, ctx: RuleContext): string {
  const table = quoteName(tableName, dialect);
  const column = quoteName(columnName, dialect);
  const fill = [
    '-- repeat for each range of keys, and commit after each one:',
    `UPDATE ${table} SET ${column} = <value> WHERE ${column} IS NULL AND <primary key> BETWEEN <first id> AND <last id>;`,
  ];
  if (dialect === 'mysql') {
    return [
      `ALTER TABLE ${table} ADD COLUMN ${column} ${type} NULL, ${bestAddColumnClause(ctx)};`,
      ...fill,
      `ALTER TABLE ${table} MODIFY COLUMN ${column} ${type} NOT NULL, ${INPLACE};`,
    ].join('\n');
  }
  const check = constraintName(tableName, columnName);
  return [
    setLockTimeout(ctx.lockTimeoutLimit),
    `ALTER TABLE ${table} ADD COLUMN ${column} ${type};`,
    ...fill,
    `ALTER TABLE ${table} ADD CONSTRAINT ${check} CHECK (${column} IS NOT NULL) NOT VALID;`,
    `ALTER TABLE ${table} VALIDATE CONSTRAINT ${check};`,
    `ALTER TABLE ${table} ALTER COLUMN ${column} SET NOT NULL;`,
    `ALTER TABLE ${table} DROP CONSTRAINT ${check};`,
  ].join('\n');
}
