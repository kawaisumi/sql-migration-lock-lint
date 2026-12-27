import { beforeAll, describe, expect, it } from 'vitest';
import { initialize, lint, lintFiles, type Diagnostic, type Dialect, type LintOptions } from '../src/index.js';
import { loadFixtures } from './helpers.js';

/*
 * Problems that once reached a user and that a fixture line cannot express.
 * Every one of them has a line under "Known mistakes" in CLAUDE.md.
 */
beforeAll(initialize);

const my: LintOptions = { dialect: 'mysql', version: '8.0.36' };
const my28: LintOptions = { dialect: 'mysql', version: '8.0.28' };
const pg: LintOptions = { dialect: 'postgres', version: '15' };
const all = (sql: string, o: LintOptions): Diagnostic[] => lint(sql, o).diagnostics;
const one = (sql: string, o: LintOptions, rule: string): Diagnostic => {
  const found = all(sql, o).filter((d) => d.ruleId === rule);
  expect(found, rule).toHaveLength(1);
  return found[0]!;
};

describe('suggested SQL holds no made-up value', () => {
  it.each([
    ["ALTER TABLE t ADD COLUMN state VARCHAR(10) NOT NULL DEFAULT 'new' AFTER email", my28, 'mysql/add-column-position-lock'],
    ["ALTER TABLE t ADD COLUMN a INT COMMENT 'x'", my, 'mysql/missing-lock-clause'],
    ["CREATE INDEX i ON t (a) WHERE state = 'new'", pg, 'pg/require-concurrent-index'],
    ["ALTER TABLE t ADD CONSTRAINT c CHECK (a <> 'new')", pg, 'pg/constraint-without-not-valid'],
    ["ALTER TABLE t ADD COLUMN a text DEFAULT md5('new' || random())", pg, 'pg/table-rewrite'],
  ])('%s', (sql, options, rule) => {
    const { safeRewriteGuide: guide } = one(sql, options, rule);
    expect(guide.sql).toBeUndefined();
    // Without SQL the first step has to say what to change.
    expect(guide.steps[0]).toMatch(/your statement|without DEFAULT/);
  });

  it('holds for every fixture: sql is complete, a template cannot run', () => {
    let templates = 0;
    for (const f of loadFixtures()) {
      for (const d of all(f.sql, f.options)) {
        const { sql, template } = d.safeRewriteGuide;
        expect(JSON.stringify(d.safeRewriteGuide), f.name).not.toContain('***');
        expect(sql ?? '', f.name).not.toMatch(/<[a-z]|BETWEEN 1 AND/);
        if (template === undefined) continue;
        templates++;
        expect(template).toMatch(/<[a-z]/);
        const text = /^[A-Z]{3,}\b/.test(template) && !template.startsWith('WHERE') ? template : `SELECT * FROM t WHERE ${template.replace(/^WHERE/, '')}`;
        expect(all(text, f.options).map((x) => x.ruleId), template).toContain('PARSE_ERROR');
      }
    }
    expect(templates).toBeGreaterThan(20);
  });
});

it('a constraint inside ADD COLUMN: sql adds the column too, or there is no sql', () => {
  const guide = (sql: string) => all(sql, pg).find((d) => /concurrent|not-valid/.test(d.ruleId))!.safeRewriteGuide;
  expect(guide('ALTER TABLE t ADD z int UNIQUE').sql).toContain('ADD COLUMN z integer;');
  expect(guide('ALTER TABLE t ADD z int DEFAULT 1 REFERENCES u (id)').sql).toBeUndefined();
  expect(guide('ALTER TABLE t ADD z int DEFAULT 1 REFERENCES u (id)').steps[0]).toContain('First add z');
  for (const sql of ['ALTER TABLE t ADD z text COLLATE "C" UNIQUE', 'ALTER TABLE t ADD z text NOT NULL UNIQUE', 'ALTER TABLE t ADD z int GENERATED ALWAYS AS (a) VIRTUAL CHECK (z > 0)']) {
    expect(guide(sql).sql, sql).toBeUndefined();
  }
  expect(one('ALTER TABLE t ADD z text COLLATE "C" DEFAULT random()::text', pg, 'pg/table-rewrite').safeRewriteGuide.sql).toBeUndefined();
  // The name of the old key is not known.
  expect(guide('ALTER TABLE t DROP CONSTRAINT t_pkey, ADD PRIMARY KEY (b)').sql).toBeUndefined();
});

describe('column type change', () => {
  const schema = (extra = ''): string => `CREATE TABLE t (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, qty INT NOT NULL DEFAULT 0, note INT, KEY kq (qty, note)${extra});`;
  const change = (options: LintOptions, create: string, sql: string, rule: string): Diagnostic => {
    const [, result] = lintFiles([{ name: '1.sql', sql: create }, { name: '2.sql', sql }], options);
    return result!.diagnostics.find((d) => d.ruleId === rule)!;
  };

  it('syncs writes and rebuilds defaults and indexes (MySQL)', () => {
    const { template } = change(my, schema(), 'ALTER TABLE t MODIFY qty BIGINT NOT NULL DEFAULT 0;', 'mysql/unsafe-column-type-change').safeRewriteGuide;
    expect(template).toMatch(/CREATE TRIGGER \w+ BEFORE INSERT/);
    expect(template).toMatch(/CREATE TRIGGER \w+ BEFORE UPDATE/);
    expect(template).toContain('NOT NULL DEFAULT <default>');
    expect(template).toContain('ADD INDEX kq_new (qty_new, note)');
    expect(template!.indexOf('LOCK TABLES')).toBeLessThan(template!.indexOf('DROP TRIGGER'));
  });
  it('syncs writes and rebuilds NOT NULL, defaults and indexes (PostgreSQL)', () => {
    const create = 'CREATE TABLE t (id int PRIMARY KEY, qty int NOT NULL DEFAULT 0); CREATE INDEX kq ON t (qty);';
    const { template } = change(pg, create, "SET lock_timeout = '1s'; ALTER TABLE t ALTER qty TYPE bigint;", 'pg/alter-column-type-rewrite').safeRewriteGuide;
    for (const part of ['BEFORE INSERT OR UPDATE', 'qty_new IS NOT NULL', 'SET DEFAULT <', 'CREATE INDEX CONCURRENTLY kq_new ON t (qty_new)']) expect(template).toContain(part);
  });
  it.each([
    [my, schema(), 'ALTER TABLE t MODIFY id BIGINT NOT NULL AUTO_INCREMENT;', 'mysql/unsafe-column-type-change'],
    [my, 'SELECT 1;', 'ALTER TABLE t MODIFY id BIGINT NOT NULL;', 'mysql/unsafe-column-type-change'],
    [pg, 'CREATE TABLE t (code int, PRIMARY KEY (code));', 'ALTER TABLE t ALTER code TYPE bigint;', 'pg/alter-column-type-rewrite'],
    [pg, 'SELECT 1;', 'ALTER TABLE t ALTER id TYPE bigint;', 'pg/alter-column-type-rewrite'],
  ])('offers no column swap for a primary key: %#', (options, create, sql, rule) => {
    const { safeRewriteGuide: guide } = change(options, create, sql, rule);
    expect(guide.template ?? guide.sql).toBeUndefined();
    expect(guide.summary).toContain('primary key');
  });
});

describe('nothing unchecked is called safe', () => {
  it('has a verdict of its own', () => {
    expect(lint('SELECT 1;', my).verdict).toBe('safe');
    expect(lint('LOCK TABLES t WRITE;', my).verdict).toBe('unchecked');
    expect(lint('LOCK TABLES t WRITE; DELETE FROM t;', my).verdict).toBe('unsafe');
    expect(lint('FOO;', { ...my, rules: { PARSE_ERROR: 'info' } }).verdict).toBe('unsafe');
  });
});

describe('one problem, one finding', () => {
  it.each([
    ['ALTER TABLE t ADD COLUMN a INT AFTER b', my28],
    ['ALTER TABLE t DROP COLUMN a', my28],
    ['ALTER TABLE t MODIFY a BIGINT', my],
    ['ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4', my],
    ['ALTER TABLE t DROP COLUMN a, ADD INDEX i (b)', my28],
  ])('%s', (sql, options) => expect(all(sql, options)).toHaveLength(1));
  it('still reports a second, worse problem', () => {
    expect(all('ALTER TABLE t DROP COLUMN a, DROP PRIMARY KEY', my28).map((d) => d.severity)).toContain('error');
  });
});

describe('severity follows from whether writes are blocked', () => {
  it.each([
    ['ALTER TABLE t DROP PRIMARY KEY', 'error'],
    ['ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES u (id)', 'error'],
    ['ALTER TABLE t DROP COLUMN a', 'warning'],
    ['ALTER TABLE t FORCE', 'warning'],
    ['ALTER TABLE t ADD INDEX i (a)', 'info'],
    ['ALTER TABLE t ADD COLUMN a INT', 'info'],
  ])('%s: %s', (sql, severity) => expect(all(sql, my28).map((d) => d.severity)).toEqual([severity]));
});

describe('the state of the table decides', () => {
  const run = (create: string, sql: string, version = '8.0.36'): string[] => {
    const [, r] = lintFiles([{ name: '1', sql: create }, { name: '2', sql }], { dialect: 'mysql', version });
    return r!.diagnostics.map((d) => `${d.severity} ${d.lockImpact.level}`);
  };
  const FULLTEXT = 'CREATE TABLE t (id INT PRIMARY KEY, a INT, b TEXT, FULLTEXT KEY ft (b));';
  const PLAIN = 'CREATE TABLE t (id INT PRIMARY KEY, a INT, b VARCHAR(20), v INT AS (a) VIRTUAL, KEY kb (b));';
  const FUNCTIONAL = 'CREATE TABLE t (id INT PRIMARY KEY, a INT, KEY kf ((a + 1)));';
  it.each([
    ['FULLTEXT index: any rebuild copies', FULLTEXT, 'ALTER TABLE t ADD COLUMN z INT;', ['error SHARED']],
    ['... unless the index goes too', FULLTEXT, 'ALTER TABLE t DROP INDEX ft, ADD COLUMN z INT;', ['warning ONLINE_REBUILD']],
    ['compressed: not INSTANT', 'CREATE TABLE t (id INT) ROW_FORMAT=COMPRESSED;', 'ALTER TABLE t ADD COLUMN z INT, ALGORITHM=INSTANT;', ['error NONE']],
    ['indexed column: not INSTANT', PLAIN, 'ALTER TABLE t DROP COLUMN b;', ['warning ONLINE_REBUILD']],
    ['virtual column: INSTANT', PLAIN, 'ALTER TABLE t DROP COLUMN v, ALGORITHM=INSTANT;', []],
    ['virtual and stored column in one statement: no INPLACE', PLAIN, 'ALTER TABLE t DROP COLUMN v, DROP COLUMN a, ALGORITHM=INPLACE, LOCK=NONE;', ['error NONE']],
    ['functional index: no INPLACE ADD COLUMN', FUNCTIONAL, 'ALTER TABLE t ADD COLUMN z INT, ALGORITHM=INPLACE, LOCK=NONE;', ['error NONE']],
    ['... INPLACE works from 8.4.9 on', FUNCTIONAL, 'ALTER TABLE t ADD COLUMN z INT, ALGORITHM=INPLACE, LOCK=NONE;', [], '8.4.9'],
    ['... but not on 9.1', FUNCTIONAL, 'ALTER TABLE t ADD COLUMN z INT, ALGORITHM=INPLACE, LOCK=NONE;', ['error NONE'], '9.1.0'],
    ['... INSTANT works', FUNCTIONAL, 'ALTER TABLE t ADD COLUMN z INT, ALGORITHM=INSTANT;', []],
    ['new virtual column does not slow down an unrelated index', PLAIN, 'ALTER TABLE t ADD COLUMN z INT AS (a) VIRTUAL, ADD INDEX i (a), ALGORITHM=INPLACE, LOCK=NONE;', []],
    ['... but an index on it', PLAIN, 'ALTER TABLE t ADD COLUMN z INT AS (a) VIRTUAL, ADD INDEX i (z), ALGORITHM=INPLACE, LOCK=NONE;', ['error NONE']],
    ['a rename takes no LOCK=NONE', PLAIN, 'ALTER TABLE t RENAME TO t2, LOCK=NONE;', ['error NONE']],
  ])('%s', (_, create, sql, expected, version = '8.0.36') => expect(run(create as string, sql as string, version as string)).toEqual(expected));

  it('8.0.29: offers INPLACE only where the server accepts it', () => {
    const o: LintOptions = { dialect: 'mysql', version: '8.0.29' };
    expect(one('ALTER TABLE t ADD COLUMN z INT', o, 'mysql/instant-ddl-bug').safeRewriteGuide.sql).toContain('ALGORITHM=INPLACE, LOCK=NONE');
    expect(one('ALTER TABLE t ADD COLUMN z INT AS (a) VIRTUAL, ADD COLUMN y INT', o, 'mysql/instant-ddl-bug').safeRewriteGuide.sql).toBeUndefined();
    expect(all('ALTER TABLE t ADD COLUMN z INT, ALGORITHM=INSTANT, LOCK=NONE', o).map((d) => d.ruleId)).toEqual(['mysql/missing-lock-clause']);
  });
  it('counts row versions, with the limit of the version', () => {
    const adds = (n: number): string => `CREATE TABLE t (id INT);${Array.from({ length: n }, (_, i) => `ALTER TABLE t ADD c${i} INT, ALGORITHM=INSTANT;`).join('')}`;
    const next = 'ALTER TABLE t ADD z INT, ALGORITHM=INSTANT;';
    expect(run(adds(63), next)).toEqual([]);
    expect(run(adds(64), next)).toEqual(['error NONE']);
    expect(run(adds(64), next, '8.0.28')).toEqual([]);
    expect(run(adds(64), next, '9.1.0')).toEqual([]);
    expect(run(adds(255), next, '9.1.0')).toEqual(['error NONE']);
  });
});

describe('input that once took minutes or passed in silence', () => {
  it.each(['CAST', 'TRIM'])('nested %s', (fn) => {
    const sql = `SELECT ${`${fn}(`.repeat(20)}a${(fn === 'CAST' ? ' AS CHAR)' : ')').repeat(20)} FROM t;`;
    const start = performance.now();
    expect(all(sql, my).map((d) => d.ruleId)).toEqual(['PARSE_ERROR']);
    expect(performance.now() - start).toBeLessThan(500);
  });
  it('unfinished index hints', () => {
    const start = performance.now();
    all(`SELECT * FROM t ${'USE INDEX FOR '.repeat(100_000)}`, my);
    expect(performance.now() - start).toBeLessThan(5000);
  });
  it('a carriage return ends a PostgreSQL comment, but not a MySQL one', () => {
    const sql = '-- harmless\rDELETE FROM users;\nSELECT 1;';
    expect(all(sql, pg).map((d) => d.ruleId)).toEqual(['sql/dml-without-where']);
    expect(all(sql, my)).toEqual([]);
  });
  it('a version comment without a given version is not guessed', () => {
    const sql = 'DELETE FROM users /*!80400 WHERE id = 1 */;';
    expect(all(sql, { dialect: 'mysql' }).map((d) => d.ruleId)).toEqual(['PARSE_ERROR']);
  });
});

describe('names and values in the output', () => {
  it('never repeats a character set that is not one', () => {
    for (const sql of ["ALTER TABLE t CONVERT TO CHARACTER SET 'hunter2';", "ALTER TABLE t MODIFY a VARCHAR(9) COLLATE 'hunter2';", 'ALTER TABLE t DEFAULT CHARSET=hunter2;']) {
      expect(JSON.stringify(all(sql, my))).not.toContain('hunter2');
      expect(all(sql, my)[0]!.ruleId).toBe('PARSE_ERROR');
    }
  });
  it.each([
    ['too long', 'x'.repeat(600)],
    ['a line break', 'a\n::error::pwned'],
    ['invisible tag characters', 'a\u{e0041}\u{e0042}\u061c\u00ad'],
  ])('keeps a hostile name out of the suggested SQL: %s', (_, name) => {
    for (const [dialect, quote] of [['mysql', '`'], ['postgres', '"']] as [Dialect, string][]) {
      const id = `${quote}${name}${quote}`;
      for (const sql of [`ALTER TABLE t ADD INDEX ${id} (b)`, `CREATE INDEX ${id} ON t (b)`, `ALTER TABLE ${id} DROP COLUMN a`, `DROP INDEX ${id}`]) {
        const out = JSON.stringify(all(sql, { dialect }));
        expect(out).not.toContain('x'.repeat(65));
        expect(out).not.toMatch(/\\n::|[\u{e0000}-\u{e007f}\u061c\u00ad]/u);
      }
    }
  });
  it('a dot inside a quoted name does not make it a schema', () => {
    expect(one('DROP INDEX "a.b";', pg, 'pg/require-concurrent-index').safeRewriteGuide.sql).toBe('DROP INDEX CONCURRENTLY IF EXISTS "a.b";');
  });
  it('uses the names that people write', () => {
    const [timeout] = all('ALTER TABLE t ADD COLUMN a int;', pg);
    expect(timeout!.message).toContain('an ACCESS EXCLUSIVE lock');
    expect(one('ALTER TABLE t ALTER a TYPE bigint;', pg, 'pg/alter-column-type-rewrite').message).toContain('to bigint ');
  });
});

describe('tables created with IF NOT EXISTS', () => {
  it('lowers a finding by one level and says why', () => {
    const d = one('CREATE TABLE IF NOT EXISTS t (a int); CREATE INDEX i ON t (a);', pg, 'pg/require-concurrent-index');
    expect(d.severity).toBe('warning');
    expect(d.reason).toContain('if it does not exist yet');
  });
  it('keeps the configured severity', () => {
    const rules = { 'pg/require-concurrent-index': 'error' } as const;
    expect(one('CREATE TABLE IF NOT EXISTS t (a int); CREATE INDEX i ON t (a);', { ...pg, rules }, 'pg/require-concurrent-index').severity).toBe('error');
  });
  it('a DELETE without WHERE stays an error', () => {
    expect(one('CREATE TABLE IF NOT EXISTS t (a int); DELETE FROM t;', pg, 'sql/dml-without-where').severity).toBe('error');
  });
});

it('a down migration does not change what is known about the schema', () => {
  const files = [
    { name: 'm/1.up.sql', sql: 'CREATE TABLE t (id INT, a VARCHAR(20)) DEFAULT CHARSET=utf8mb4;' },
    { name: 'm/2.down.sql', sql: 'DROP TABLE t;' },
    { name: 'm/2.up.sql', sql: 'ALTER TABLE t MODIFY a VARCHAR(100), ALGORITHM=INPLACE, LOCK=NONE;' },
  ];
  expect(lintFiles(files, my)[2]!.diagnostics).toHaveLength(1);
});
