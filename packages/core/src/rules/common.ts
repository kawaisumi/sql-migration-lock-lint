import type { Dialect, LockImpact, SafeRewriteGuide } from '../types.js';
import { cleanIdentifier, displayName, quoteName } from '../sql-text.js';
import type { Finding, Rule, RuleDoc } from './types.js';

const BOTH: readonly Dialect[] = ['mysql', 'postgres'];

const READ_SCAN: LockImpact = {
  level: 'NONE',
  blocksReads: false,
  blocksWrites: false,
  tableRewrite: false,
  summary: 'No blocking lock, but the query reads the whole table or index.',
};

function same(doc: RuleDoc): Record<Dialect, RuleDoc> {
  return { mysql: doc, postgres: doc };
}

// ------------------------------------------------------------------ 9

export const dmlWithoutWhere: Rule = {
  id: 'sql/dml-without-where',
  dialects: BOTH,
  severity: 'error',
  fixedSeverity: true,
  docs: same({
    title: 'UPDATE or DELETE without WHERE changes every row',
    why: 'A missing WHERE is usually a mistake. Even when it is intended, one statement locks every row until commit, bloats the undo log or the table, and makes replicas lag.',
    versionNotes: ['Applies to every version. A condition that is always true, such as WHERE 1 = 1 or id = id, counts as missing.'],
    unsafe: "UPDATE users SET plan = 'free';",
    safe: "UPDATE users SET plan = 'free' WHERE id BETWEEN 1 AND 10000; -- repeat per range",
    references: [
      'https://dev.mysql.com/doc/refman/8.0/en/innodb-locks-set.html',
      'https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS',
    ],
  }),
  check(stmt, ctx) {
    const isAlwaysSet = (table: string, column: string): boolean =>
      (ctx.history.isPrimaryKey(table, column) ?? column.toLowerCase() === 'id') || ctx.history.columnType(table, column)?.notNull === true;
    return stmt.facts.flatMap((f): Finding[] => {
      if (f.fact !== 'dml') return [];
      if (f.where === 'present' && !(f.allWhereSet !== undefined && isAlwaysSet(f.table, f.allWhereSet))) return [];
      const table = quoteName(f.table, stmt.dialect);
      const range = 'WHERE <primary key> BETWEEN <first id> AND <last id>;';
      const batch = f.verb === 'DELETE' ? `DELETE FROM ${table} ${range}` : `UPDATE ${table} SET <your assignments> ${range}`;
      return [
        {
          offset: f.offset,
          table: f.table,
          message: `${f.verb} on ${displayName(f.table)} ${f.where === 'missing' ? 'has no WHERE clause' : 'has a WHERE clause that is always the same for every row'}.`,
          reason: 'The statement changes every row and holds all row locks until the transaction ends.',
          lockImpact: {
            level: 'ROW_LOCKS',
            blocksReads: false,
            blocksWrites: true,
            tableRewrite: false,
            summary: 'Row locks on the whole table until commit: other writers wait.',
          },
          safeRewriteGuide: {
            summary: 'Add the intended filter, or process the table in primary-key batches.',
            steps: [
              'If only some rows are meant, add the missing condition.',
              'If all rows are meant, loop over primary-key ranges and commit after each batch, as in template.',
              ...(f.verb === 'DELETE' ? ['To empty a table completely, TRUNCATE is faster but takes an exclusive lock.'] : []),
            ],
            template: batch,
          },
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 10

const DATE_FUNCTIONS = /^(date|cast to date|cast as date|year|month|extract|date_trunc|date_format|to_char|day|dayofmonth)$/i;

function sargableGuide(fn: string, column: string, dialect: Dialect): SafeRewriteGuide {
  const col = quoteName(column, dialect);
  if (DATE_FUNCTIONS.test(fn)) {
    return {
      summary: 'Compare the bare column with a half-open range.',
      steps: ['Move the calculation to the constant side, as in template. The index on the column can then be used.'],
      template: `${col} >= <start> AND ${col} < <start of the next period>`,
    };
  }
  const isCase = /^(lower|upper|lcase|ucase)$/i.test(fn);
  const name = `idx_${cleanIdentifier(column)}_${isCase ? fn.toLowerCase() : 'expr'}`.replace(/\W/g, '_').slice(0, 60);
  const expression = isCase ? `${fn.toLowerCase()}(${col})` : `<the same expression on ${col}>`;
  return {
    summary: isCase
      ? 'Store or compare the value in one case, or index the expression.'
      : 'Move the calculation to the constant side, or index the expression.',
    steps: [
      ...(isCase && dialect === 'mysql'
        ? ['The default MySQL collations (_ci) already ignore case: compare the bare column and drop the function.']
        : []),
      `Rewrite the condition so ${col} stands alone on one side.`,
      dialect === 'mysql'
        ? `Or add an index on the expression (8.0.13+): ALTER TABLE <table> ADD INDEX ${name} ((${expression})), ALGORITHM=INPLACE, LOCK=SHARED; (blocks writes while it builds)`
        : `Or add an index on the expression: CREATE INDEX CONCURRENTLY ${name} ON <table> (${expression});`,
      'When such an index exists, add: -- lock-lint-ignore sql/non-sargable-predicate: <index name>',
    ],
  };
}

export const nonSargablePredicate: Rule = {
  id: 'sql/non-sargable-predicate',
  performanceOnly: true,
  dialects: BOTH,
  severity: 'warning',
  docs: same({
    title: 'A function on the column hides it from the index',
    why: 'A B-tree index stores the raw column value. Once the column is wrapped in a function, the database has to compute it for every row and scans the table. An UPDATE or DELETE with such a filter also locks more rows than it changes in MySQL.',
    versionNotes: ['An index on the same expression solves it: PostgreSQL in every version, MySQL 8.0.13+.'],
    unsafe: "SELECT * FROM orders WHERE DATE(created_at) = '2026-01-01';",
    safe: "SELECT * FROM orders WHERE created_at >= '2026-01-01' AND created_at < '2026-01-02';",
    references: [
      'https://dev.mysql.com/doc/refman/8.0/en/create-index.html#create-index-functional-key-parts',
      'https://www.postgresql.org/docs/current/indexes-expressional.html',
    ],
  }),
  check(stmt, ctx) {
    return stmt.facts.flatMap((f): Finding[] => {
      if (f.fact !== 'function_on_column' || ctx.history.hasExpressionIndex(f.fn, f.column)) return [];
      return [
        {
          offset: f.offset,
          message: `${cleanIdentifier(f.fn)} on column ${displayName(f.column)} prevents a normal index from being used.`,
          reason: 'The filter compares a computed value, so an index on the bare column cannot narrow the search.',
          lockImpact: READ_SCAN,
          safeRewriteGuide: sargableGuide(f.fn, f.column, stmt.dialect),
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 11

export const leadingWildcardLike: Rule = {
  id: 'sql/leading-wildcard-like',
  performanceOnly: true,
  dialects: BOTH,
  severity: 'warning',
  docs: {
    mysql: {
      title: 'LIKE with a leading wildcard scans the whole table',
      why: 'A B-tree index can only search by prefix. A pattern that starts with % or _ has no prefix, so every row or index entry is read.',
      versionNotes: ['The ngram FULLTEXT parser covers substring search in every 8.x release.'],
      unsafe: "SELECT * FROM users WHERE email LIKE '%@example.com';",
      safe: "SELECT * FROM users WHERE email LIKE 'alice%';",
      references: ['https://dev.mysql.com/doc/refman/8.0/en/fulltext-search-ngram.html'],
    },
    postgres: {
      title: 'LIKE with a leading wildcard scans the whole table',
      why: 'A B-tree index can only search by prefix. A pattern that starts with % or _ has no prefix, so every row is read.',
      versionNotes: ['A pg_trgm GIN index supports LIKE and ILIKE with leading wildcards.'],
      unsafe: "SELECT * FROM users WHERE email LIKE '%@example.com';",
      safe: "SELECT * FROM users WHERE email LIKE 'alice%';",
      references: ['https://www.postgresql.org/docs/current/pgtrgm.html'],
    },
  },
  check(stmt) {
    return stmt.facts.flatMap((f): Finding[] => {
      if (f.fact !== 'leading_wildcard') return [];
      const column = quoteName(f.column, stmt.dialect);
      const index = `idx_${cleanIdentifier(f.column)}`.replace(/\W/g, '_');
      const mysql = stmt.dialect === 'mysql';
      return [
        {
          offset: f.offset,
          message: `${f.operator} on ${displayName(f.column)} starts with a wildcard, so no B-tree index can be used.`,
          reason: 'The pattern has no fixed prefix, and the database has to test every row.',
          lockImpact: READ_SCAN,
          safeRewriteGuide: {
            summary: `Search by prefix, or use a ${mysql ? 'FULLTEXT (ngram)' : 'pg_trgm'} index for substring search.`,
            steps: [
              `If a prefix search is enough, remove the leading wildcard, as in template.`,
              mysql
                ? `For substring search: ALTER TABLE <table> ADD FULLTEXT INDEX ${index}_ft (${column}) WITH PARSER ngram, ALGORITHM=INPLACE, LOCK=SHARED; (blocks writes while it builds), then MATCH (${column}) AGAINST (<keyword> IN BOOLEAN MODE).`
                : `For substring search: CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE INDEX CONCURRENTLY ${index}_trgm ON <table> USING gin (${column} gin_trgm_ops);`,
              ...(mysql ? [] : ['When such an index exists, add: -- lock-lint-ignore sql/leading-wildcard-like: <index name>']),
            ],
            template: `${column} LIKE <prefix followed by %>`,
          },
        },
      ];
    });
  },
};

// ------------------------------------------------------------------ 12

export const DEFAULT_MAX_OFFSET = 10_000;

export const limitWithoutOrderBy: Rule = {
  id: 'sql/limit-without-order-by',
  performanceOnly: true,
  dialects: BOTH,
  severity: 'warning',
  docs: same({
    title: 'LIMIT without ORDER BY, or a very large OFFSET',
    why: 'Without ORDER BY the database may return any rows, so pages overlap or miss rows. A large OFFSET reads and discards every skipped row, so deep pages get slower and slower.',
    versionNotes: [
      `OFFSET is reported above ${DEFAULT_MAX_OFFSET}. Change it with the maxOffset option.`,
      'Not reported: aggregates that return one row, EXISTS probes, LIMIT 0, and LIMIT 1 with an equality filter.',
    ],
    unsafe: 'SELECT * FROM orders LIMIT 20 OFFSET 100000;',
    safe: 'SELECT * FROM orders WHERE id > 123456 ORDER BY id LIMIT 20;',
    references: [
      'https://www.postgresql.org/docs/current/queries-limit.html',
      'https://dev.mysql.com/doc/refman/8.0/en/limit-optimization.html',
    ],
  }),
  check(stmt, ctx) {
    const configured = ctx.options.maxOffset;
    const maxOffset = typeof configured === 'number' ? configured : DEFAULT_MAX_OFFSET;
    return stmt.facts.flatMap((f): Finding[] => {
      if (f.fact !== 'limit') return [];
      const guide: SafeRewriteGuide = {
        summary: 'Order by a unique key and continue after the last row seen (keyset pagination).',
        steps: ['Sort by a unique, indexed column.', 'Pass the last key of the previous page instead of an OFFSET.'],
        template: 'WHERE <unique key> > <last key of the previous page> ORDER BY <unique key> LIMIT <page size>',
      };
      if (f.rowOffset !== undefined && f.rowOffset > maxOffset) {
        return [
          {
            offset: f.offset,
            message: `OFFSET ${f.rowOffset} reads and discards that many rows for every page.`,
            reason: 'The database cannot jump to an offset. It produces every skipped row first.',
            lockImpact: READ_SCAN,
            safeRewriteGuide: guide,
          },
        ];
      }
      const probe = f.limit === 0 || (f.limit === 1 && f.rowOffset === undefined && f.hasEqualityFilter);
      if (f.ordered || f.orderIrrelevant || probe) return [];
      return [
        {
          offset: f.offset,
          message: 'LIMIT without ORDER BY returns an arbitrary set of rows.',
          reason: 'Row order is undefined without ORDER BY and changes with the plan, so results and pages are not stable.',
          lockImpact: { ...READ_SCAN, summary: 'No blocking lock. The result is not deterministic.' },
          safeRewriteGuide: guide,
        },
      ];
    });
  },
};
