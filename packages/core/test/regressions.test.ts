import { beforeAll, describe, expect, it } from 'vitest';
import { initialize, lint, lintFiles, SchemaHistory, type Diagnostic, type Dialect, type LintOptions } from '../src/index.js';
import { HARMLESS } from '../src/parser/postgres.js';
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

/** Without the two rules about what happens after the statement. */
const aboutLocks = (diagnostics: Diagnostic[]): Diagnostic[] => diagnostics.filter((d) => d.ruleId !== 'sql/data-loss' && d.ruleId !== 'sql/breaking-rename');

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
  ])('%s', (sql, options) => expect(aboutLocks(all(sql, options))).toHaveLength(1));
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
  ])('%s: %s', (sql, severity) => expect(aboutLocks(all(sql, my28)).map((d) => d.severity)).toEqual([severity]));
});

describe('the state of the table decides', () => {
  const run = (create: string, sql: string, version = '8.0.36'): string[] => {
    const [, r] = lintFiles([{ name: '1', sql: create }, { name: '2', sql }], { dialect: 'mysql', version });
    return aboutLocks(r!.diagnostics).map((d) => `${d.severity} ${d.lockImpact.level}`);
  };
  const FULLTEXT = 'CREATE TABLE t (id INT PRIMARY KEY, a INT, b TEXT, FULLTEXT KEY ft (b));';
  const PLAIN = 'CREATE TABLE t (id INT PRIMARY KEY, a INT, b VARCHAR(20), v INT AS (a) VIRTUAL, KEY kb (b));';
  const FUNCTIONAL = 'CREATE TABLE t (id INT PRIMARY KEY, a INT, KEY kf ((a + 1)));';
  it.each([
    ['FULLTEXT index: any rebuild copies', FULLTEXT, 'ALTER TABLE t ADD COLUMN z INT;', ['error SHARED']],
    ['... unless the index goes too', FULLTEXT, 'ALTER TABLE t DROP INDEX ft, ADD COLUMN z INT;', ['warning ONLINE_REBUILD']],
    ['compressed: not INSTANT', 'CREATE TABLE t (id INT) ROW_FORMAT=COMPRESSED;', 'ALTER TABLE t ADD COLUMN z INT, ALGORITHM=INSTANT;', ['error NONE']],
    ['indexed column: not INSTANT', PLAIN.replace(' v INT AS (a) VIRTUAL,', ''), 'ALTER TABLE t DROP COLUMN b;', ['warning ONLINE_REBUILD']],
    // Error 1846 on a real 8.0.36, because the virtual column behind it moves.
    ['... and in front of a virtual column: no INPLACE either', PLAIN, 'ALTER TABLE t DROP COLUMN b;', ['error SHARED']],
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
    // The step budget ends it, at the same point on every machine. The time only has to rule out minutes.
    expect(all(sql, my).map((d) => d.reason)).toEqual([expect.stringContaining('takes too long to analyze')]);
    expect(performance.now() - start).toBeLessThan(5000);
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

describe('a blocking statement is never safe', () => {
  const verdict = (sql: string, o: LintOptions = my): string => lint(sql, o).verdict;

  it.each([
    'ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0), ALGORITHM=COPY, LOCK=SHARED',
    'ALTER TABLE t ADD COLUMN b INT AS (a + 1) STORED, ALGORITHM=COPY, LOCK=SHARED',
    'ALTER TABLE t ADD FULLTEXT INDEX f (a), ALGORITHM=INPLACE, LOCK=SHARED',
    'ALTER TABLE t ADD FULLTEXT INDEX f (a), LOCK=EXCLUSIVE',
    'ALTER TABLE t MODIFY a BIGINT, ALGORITHM=COPY',
  ])('with an explicit clause: %s', (sql) => {
    expect(verdict(sql)).not.toBe('safe');
    const found = all(sql, my);
    expect(found.some((d) => d.lockImpact.blocksWrites && (d.acknowledged || d.severity !== 'info'))).toBe(true);
  });

  it('no suggested SQL of any fixture ends in a statement that blocks', () => {
    let checked = 0;
    for (const f of loadFixtures()) {
      for (const d of all(f.sql, f.options)) {
        const { sql } = d.safeRewriteGuide;
        if (sql === undefined || !/^(ALTER|CREATE|SET|DROP)\b/.test(sql)) continue;
        checked++;
        const again = lint(sql, f.options);
        expect(again.diagnostics.filter((x) => x.acknowledged && x.lockImpact.blocksWrites), `${f.name}:${d.line}\n${sql}`).toEqual([]);
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  it('an ignore comment is acknowledged, not safe, and is listed', () => {
    const r = lint('-- lock-lint-ignore sql/data-loss: agreed\nDROP TABLE t;', my);
    expect(r).toMatchObject({ verdict: 'acknowledged', diagnostics: [], ignored: [{ ruleId: 'sql/data-loss', line: 2 }] });
    expect(verdict('-- lock-lint-ignore UNCHECKED_STATEMENT: read it\nLOCK TABLES t WRITE;')).toBe('acknowledged');
    expect(verdict("-- lock-lint-ignore sql/non-sargable-predicate: small\nSELECT * FROM t WHERE LOWER(a) = 'x';")).toBe('safe');
  });
  it.each([
    'ALTER SCHEMA app RENAME TO old',
    'ALTER VIEW v RENAME TO w',
    "ALTER TYPE mood RENAME VALUE 'a' TO 'b'",
    'ALTER DATABASE a RENAME TO b',
    'ALTER VIEW v SET SCHEMA old',
    'DROP FOREIGN TABLE f',
    'DROP MATERIALIZED VIEW m',
    "COPY t FROM PROGRAM 'x'",
    "ALTER SYSTEM SET work_mem = '1GB'",
    'SET session_replication_role = replica',
  ])('PostgreSQL: %s', (sql) => expect(verdict(sql, pg)).toBe('unchecked'));
  it('a severity that the configuration lowers is acknowledged too', () => {
    expect(verdict('DROP TABLE t;', { ...my, rules: { 'sql/data-loss': 'info' } })).toBe('acknowledged');
  });
  it('a table that only may be new leaves the result open', () => {
    expect(verdict('CREATE TABLE IF NOT EXISTS t (a INT); ALTER TABLE t FORCE;')).toBe('unchecked');
    expect(verdict('CREATE TABLE t (a INT); ALTER TABLE t FORCE;')).toBe('safe');
  });
  it('a call of an unknown function is unchecked', () => {
    for (const o of [my, pg]) {
      expect(verdict('SELECT wipe_users();', o)).toBe('unchecked');
      expect(verdict('INSERT INTO t (a) SELECT wipe_users() FROM u;', o)).toBe('unchecked');
      expect(verdict("SELECT COUNT(*), COALESCE(MAX(a), 1), REPLACE(b, 'x', 'y'), NOW() FROM t WHERE EXISTS (SELECT 1 FROM u);", o)).toBe('safe');
    }
    expect(verdict('SELECT ops.now();', pg)).toBe('unchecked');
    expect(verdict("SELECT query_to_xml('DELETE FROM users', true, true, '');", pg)).toBe('unchecked');
    expect(verdict('DO $$ BEGIN PERFORM wipe_users(); END $$;', pg)).toBe('unchecked');
  });
});

describe('the transaction around a statement', () => {
  const FK = "SET lock_timeout = '5s';\nALTER TABLE o ADD CONSTRAINT c FOREIGN KEY (a) REFERENCES u (id) NOT VALID;\nALTER TABLE o VALIDATE CONSTRAINT c;";
  const found = (o: LintOptions, sql = FK): string[] => all(sql, o).map((d) => `${d.severity} ${d.ruleId}`);

  it('the setting decides, and without it there is a hint', () => {
    expect(found({ ...pg, singleTransaction: true })).toEqual(['error pg/long-lock-in-transaction']);
    expect(found({ ...pg, singleTransaction: false })).toEqual([]);
    expect(found(pg)).toEqual(['info pg/long-lock-in-transaction']);
    expect(one(FK, pg, 'pg/long-lock-in-transaction').message).toContain('If the migration tool');
  });
  it.each(['-- lock-lint-no-transaction', '-- +goose NO TRANSACTION', '-- migrate:up transaction:false', '-- +migrate Up notransaction', '-- atlas:txmode none'])('%s opts out', (comment) => {
    // The comment contradicts the setting, so the result is not simply safe.
    expect(found({ ...pg, singleTransaction: true }, `${comment}\n${FK}`)).toEqual(['info pg/long-lock-in-transaction']);
    expect(lint(`${comment}\n${FK}`, { ...pg, singleTransaction: true }).verdict).toBe('acknowledged');
    expect(found(pg, `${comment}\n${FK}`)).toEqual([]);
  });
  it('a file with CONCURRENTLY cannot be wrapped, so there is no hint', () => {
    expect(found(pg, `${FK}\nCREATE INDEX CONCURRENTLY i ON o (a);`)).toEqual([]);
  });
});

it('repeated hints are one finding that names the other lines', () => {
  const sql = Array.from({ length: 250 }, (_, i) => `ALTER TABLE t${i} ADD COLUMN a INT;`).join('\n');
  const { diagnostics, verdict } = lint(sql, my);
  expect(diagnostics).toHaveLength(3);
  expect(diagnostics.flatMap((d) => [d.line, ...d.alsoLines!]).sort((a, b) => a - b)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
  expect(verdict).toBe('safe');
});

describe('placeholders', () => {
  const values = { schema: 'app', long: 'a_much_longer_name' };
  it('names the missing value', () => {
    const d = one('SELECT 1;\nALTER TABLE ${schema}.users ADD COLUMN a INT;', my, 'PARSE_ERROR');
    expect(d.reason).toContain('${schema}');
    expect(d.reason).toContain('placeholders');
  });
  it('keeps the positions of the file', () => {
    const at = (sql: string): string[] => all(sql, { ...my, placeholders: values }).map((d) => `${d.line}:${d.column}`);
    expect(at('ALTER TABLE ${long}.t ADD COLUMN a INT; DROP TABLE ${schema}.x;')).toEqual(['1:23', '1:41']);
    expect(at('-- ${long}\nSELECT 1;\n  DROP TABLE t;')).toEqual(['3:3']);
  });
  it('a value can bring a statement of its own', () => {
    expect(all('${extra} SELECT 1;', { ...my, placeholders: { extra: 'DELETE FROM t;' } }).map((d) => d.ruleId)).toEqual(['sql/dml-without-where']);
  });
  it('refuses odd names and values without repeating them', () => {
    for (const placeholders of [{ 'a b': 'hunter2' }, { a: 5 }, { a: 'hunter2'.repeat(5000) }]) {
      expect(() => lint('SELECT 1', { ...my, placeholders: placeholders as unknown as Record<string, string> })).toThrow(/^(?!.*hunter2)/);
    }
  });
});

describe('quoting cannot be switched in silence', () => {
  const errors = (sql: string, o: LintOptions): string[] => all(sql, o).map((d) => d.ruleId);

  it.each([
    "SET sql_mode = CONCAT('NO_BACK', 'SLASH_ESCAPES')",
    "SET sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES')",
    "SET SESSION sql_mode = UPPER('no_backslash_escapes')",
    'SET sql_mode = 1048576',
    "SET @m = 'ANSI', sql_mode = @m",
    "SET @m = @@sql_mode; SELECT 'ANSI' INTO @m; SET sql_mode = @m",
    'SET NAMES gbk',
    "SET @c = 'gbk'; SET character_set_client = @c",
    "SET NAMES 'big5' COLLATE 'big5_bin'",
    "SET character_set_client = 'sjis'",
  ])('MySQL: %s', (sql) => expect(errors(`${sql};`, my)).toEqual(['PARSE_ERROR']));
  it('MySQL: harmless modes and the lines of mysqldump pass', () => {
    const sql = "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;\nSET NAMES utf8mb4;\nSET @cs = @@character_set_client;\nSET character_set_client = utf8mb4;\nSET character_set_client = @cs;\nSET sql_mode = REPLACE(@@sql_mode, 'ONLY_FULL_GROUP_BY', '');\n/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;";
    expect(lint(sql, my).verdict).toBe('safe');
  });
  it.each([
    "SELECT set_config('standard_' || 'conforming_strings', 'off', false)",
    "SELECT 1 WHERE set_config('standard_conforming_strings', 'off', false) = 'off'",
    "UPDATE pg_settings SET setting = 'off' WHERE name = 'standard_conforming_strings'",
    "SET client_encoding = 'SJIS'",
    "SET client_encoding = 'WIN936'",
    "SET NAMES 'uhc'",
  ])('PostgreSQL: %s', (sql) => expect(errors(`${sql};`, pg)).toEqual(['PARSE_ERROR']));
});

it('a special space is not a separator', () => {
  for (const space of ['\u00a0', '\u3000', '\ufeff', '\u200b']) {
    expect(all(`SELECT 1 --${space}\n; DELETE FROM t;`, my).map((d) => d.ruleId), escape(space)).toContain('PARSE_ERROR');
    expect(all(`DROP${space}TABLE t;`, pg).map((d) => d.ruleId)).toEqual(['PARSE_ERROR']);
    expect(all(`-- a${space}b\nSELECT 'a${space}b';`, my)).toEqual([]);
  }
});

it('a byte order mark at the start of a file is no special space', () => {
  expect(all('\ufeffSELECT 1;', pg)).toEqual([]);
});

describe('a temporary table is gone when the server drops it', () => {
  it.each([
    'BEGIN; CREATE TEMP TABLE users (a int) ON COMMIT DROP; COMMIT;',
    'CREATE TEMP TABLE users (a int) ON COMMIT DROP;',
    'CREATE TEMP TABLE users (a int); DISCARD TEMP;',
    'CREATE TEMP TABLE users (a int); DISCARD ALL;',
    "CREATE TABLE users (a int); DO $$ BEGIN PERFORM set_config('search_path', 'prod', false); END $$;",
    "CREATE TABLE users (a int); SELECT set_config('search_path', current_user, false);",
  ])('%s', (before) => {
    expect(all(`${before} DROP TABLE users;`, pg).map((d) => d.ruleId)).toContain('sql/data-loss');
  });
  it('and not before', () => {
    expect(all('BEGIN; CREATE TEMP TABLE users (a int) ON COMMIT DROP; DROP TABLE users; COMMIT;', pg)).toEqual([]);
  });
});

it('a table name never reaches a shell command unless it is plain', () => {
  for (const name of ['a;$(id)', "a'b", 'a b', 'a"b', '-x$y']) {
    const out = JSON.stringify(all(`ALTER TABLE \`${name}\` ADD FULLTEXT INDEX f (b), MODIFY \`c$(id)\` BIGINT;`, my));
    for (const command of out.match(/gh-ost --[^)]*/g) ?? []) expect(command).not.toMatch(/\$|;|'/);
    expect(out).toContain('--table=<table>');
  }
});

it('lock_timeout that is longer than ten minutes protects nothing', () => {
  expect(all("SET lock_timeout = '24h'; ALTER TABLE t ADD COLUMN a int;", pg).map((d) => d.ruleId)).toEqual(['pg/missing-lock-timeout']);
});

it('a foreign key that is not checked comes with a query for orphans', () => {
  const d = one('SET foreign_key_checks = 0; ALTER TABLE o ADD FOREIGN KEY (a, b) REFERENCES u (x, y), ALGORITHM=INPLACE, LOCK=NONE;', my, 'mysql/missing-lock-clause');
  expect(d.acknowledged).toBe(true);
  expect(d.safeRewriteGuide.steps.join('\n')).toMatch(/SELECT COUNT\(\*\) FROM o .*LEFT JOIN u /);
});

it('MySQL parsing has a budget, whatever is nested', () => {
  for (const [open, close] of [['(SELECT NOT(', '))'], ['CAST(', ' AS CHAR)'], ['TRIM(', ')'], ['IF(1,', ',2)'], ['(', ')'], ['CASE WHEN ', ' THEN 1 END']] as const) {
    for (const end of ['1', '1 !!']) {
      const start = performance.now();
      all(`SELECT ${open.repeat(20)}${end}${close.repeat(20)};`, my);
      expect(performance.now() - start, open).toBeLessThan(5000);
    }
  }
});

describe('third attack test', () => {
  const verdict = (sql: string, o: LintOptions = pg): string => lint(sql, o).verdict;
  const block = (body: string, declare = ''): string => `DO $$ ${declare && `DECLARE ${declare} `}BEGIN ${body} END $$;`;

  it.each([
    block('x := f();', 'x int;'),
    block('NULL;', 'x int := f();'),
    block('NULL;', 'c CURSOR FOR SELECT f();'),
    block('IF f() > 0 THEN NULL; END IF;'),
    block("RAISE NOTICE '%', f();"),
    block('FOR i IN 1..f() LOOP NULL; END LOOP;'),
    block('WHILE f() > 0 LOOP NULL; END LOOP;'),
    block('ASSERT f() > 0;'),
    block('OPEN c FOR SELECT f();', 'c refcursor;'),
    block('CALL p();'),
    'CREATE TABLE k (a int); ALTER TABLE k ADD COLUMN b int DEFAULT f();',
    'CREATE TABLE k (a int); ALTER TABLE k ALTER a TYPE text USING f()::text;',
    'CREATE TABLE k (a int, b int DEFAULT f());',
    'CREATE TABLE k (a int CHECK (g(a)));',
    'CREATE TABLE k (a int); CREATE TRIGGER t BEFORE INSERT ON k FOR EACH ROW EXECUTE FUNCTION tf();',
    'CREATE FUNCTION lower(int) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;',
    'CREATE OPERATOR @@@ (leftarg = int, rightarg = int, function = g);',
    'CREATE CAST (ct AS int) WITH FUNCTION g(ct);',
    'CREATE DOMAIN d AS int CHECK (g(VALUE));',
    'CREATE VIEW v AS SELECT f() AS x;',
    "SET search_path = evil, pg_catalog; SELECT lower('a');",
    "ALTER ROLE CURRENT_USER SET search_path = evil;",
    'SELECT pg_sleep(1000);',
  ])('own code is not called safe: %s', (sql) => expect(verdict(sql)).toBe('unchecked'));

  it('ordinary blocks and defaults stay safe', () => {
    expect(verdict(block('x := lower(y) || 1; IF x IS NULL THEN RAISE NOTICE \'%\', x; END IF; a[1] := 2; FOR i IN 1..3 LOOP NULL; END LOOP;', 'x text; y text := \'a\'; a int[];'))).toBe('safe');
    expect(verdict('CREATE TABLE k (id uuid DEFAULT gen_random_uuid(), at timestamptz DEFAULT now());')).toBe('safe');
    // This limits the running application too, so it was wrong to call it safe.
    expect(verdict('ALTER ROLE app SET statement_timeout = 5000;')).toBe('unchecked');
  });

  it.each([
    [block("x := set_config('standard_conforming_strings', 'off', false);", 'x text;'), pg],
    [block("OPEN c FOR EXECUTE 'SELECT 1';", 'c refcursor;'), pg],
    ['ALTER ROLE CURRENT_USER SET standard_conforming_strings = off;', pg],
    ['ALTER DATABASE d SET standard_conforming_strings = off;', pg],
    ["SET @OLD = @@sql_mode; SET @ÖLD = 'NO_BACKSLASH_ESCAPES'; SET sql_mode = @OLD;", my],
  ])('no way around the quoting mode: %s', (sql, o) => expect(all(sql, o).map((d) => d.ruleId)).toContain('PARSE_ERROR'));

  it.each([
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS a int; ALTER TABLE users DROP COLUMN a;',
    `${block('ALTER TABLE users ADD COLUMN a int; EXCEPTION WHEN duplicate_column THEN NULL;')} ALTER TABLE users DROP COLUMN a;`,
    'ALTER TABLE users ADD COLUMN a int; ALTER TABLE users RENAME a TO b; ALTER TABLE users RENAME old TO a; ALTER TABLE users DROP COLUMN a;',
    'CREATE TABLE n (id int); ALTER TABLE users INHERIT n; TRUNCATE n;',
    'CREATE TABLE m (id int); CREATE TABLE n (id int); ALTER TABLE m INHERIT n; ALTER TABLE users INHERIT m; TRUNCATE n;',
    'CREATE TABLE n (id int); ALTER TABLE n ATTACH PARTITION users DEFAULT; DROP TABLE n;',
    'CREATE TABLE n (id int PRIMARY KEY); TRUNCATE n CASCADE;',
    'CREATE SCHEMA AUTHORIZATION CURRENT_USER; CREATE TABLE users (id int); TRUNCATE public.users;',
  ])('what looks new can be old: %s', (sql) => expect(all(sql, pg).map((d) => d.ruleId)).toContain('sql/data-loss'));

  it('a WHERE that every row meets', () => {
    for (const o of [my, pg]) {
      for (const where of ['id IS NOT NULL', 'id IN (SELECT id FROM users)', 'EXISTS (SELECT 1)', 'id > 0', 'id >= 1']) {
        expect(all(`DELETE FROM users WHERE ${where};`, o).map((d) => d.ruleId), where).toEqual(['sql/dml-without-where']);
      }
      for (const where of ['deleted_at IS NOT NULL', 'id IN (SELECT id FROM old)', 'EXISTS (SELECT 1 FROM t WHERE t.id = users.id)', 'id > 100', 'amount > 0']) {
        expect(all(`DELETE FROM users WHERE ${where};`, o), where).toEqual([]);
      }
    }
  });

  it('settings of the whole server, waiting functions and switched off checks', () => {
    for (const sql of ['SET GLOBAL read_only = 1;', 'SET PERSIST max_connections = 1;', 'SELECT GET_LOCK("a", 99);', 'SELECT SLEEP(1000);']) {
      expect(verdict(sql, my), sql).toBe('unchecked');
    }
    expect(verdict('SET @@GLOBAL.super_read_only = ON;', my)).not.toBe('safe');
    expect(verdict('SELECT f();', { ...pg, rules: { UNCHECKED_STATEMENT: 'off' } })).toBe('unchecked');
  });
  it('a placeholder without a value inside a string', () => {
    for (const o of [my, pg]) expect(verdict("INSERT INTO t (a) VALUES ('${env}');", o)).toBe('unchecked');
    expect(verdict("INSERT INTO t (a) VALUES ('${env}');", { ...pg, placeholders: { env: 'prod' } })).toBe('safe');
  });
});

describe('safe needs a construct that is known', () => {
  const verdict = (sql: string, o: LintOptions = pg): string => lint(sql, o).verdict;
  const rules = (sql: string): string[] => all(sql, pg).map((d) => d.ruleId);

  it('the list of harmless PostgreSQL statements only grows on purpose', () => {
    // Before you change this copy: can the statement run code, change what a later name or string means, or hold a lock?
    // An entry covers every form of the statement. Say no if only some of them are harmless, or handle the others in collectDdl.
    expect([...HARMLESS].sort().join(' ')).toBe(
      'AlterDefaultPrivilegesStmt AlterEnumStmt AlterSeqStmt AlterStatsStmt CheckPointStmt ClosePortalStmt CommentStmt CompositeTypeStmt ' +
        'ConstraintsSetStmt CopyStmt CreateDomainStmt CreateEnumStmt CreateFunctionStmt CreateRoleStmt CreateSchemaStmt CreateSeqStmt ' +
        'CreateStatsStmt DeallocateStmt DeclareCursorStmt DeleteStmt DiscardStmt DoStmt ExplainStmt FetchStmt GrantRoleStmt GrantStmt ' +
        'InsertStmt ListenStmt NotifyStmt PrepareStmt SelectStmt TransactionStmt UnlistenStmt UpdateStmt VariableSetStmt ' +
        'VariableShowStmt ViewStmt',
    );
  });

  it.each([
    'CREATE EVENT TRIGGER e ON ddl_command_start EXECUTE FUNCTION tf();',
    'CREATE OPERATOR CLASS o FOR TYPE int USING btree AS FUNCTION 1 g(int, int);',
    "LOAD 'x';",
    'CREATE EXTENSION unknown_thing;',
    'CREATE SUBSCRIPTION s CONNECTION \'\' PUBLICATION p;',
    'CREATE TEXT SEARCH PARSER p (start = a, gettoken = b, end = c, lextypes = d);',
    'CREATE OR REPLACE FUNCTION audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;',
    'SELECT a <-> b FROM t;',
    'SELECT 1 OPERATOR(evil.+) 2;',
    "SET made_up.setting = 'x';",
    'SET backslash_quote = on;',
  ])('PostgreSQL, unchecked: %s', (sql) => expect(verdict(sql)).toBe('unchecked'));

  it.each(['SET sql_log_bin = 0;', 'SET SESSION old_alter_table = 1;', 'SET made_up = 1;', 'START REPLICA;'])('MySQL, not safe: %s', (sql) => {
    expect(verdict(sql, my)).not.toBe('safe');
  });

  it('ordinary migrations and the head of a dump stay safe', () => {
    for (const sql of [
      "SET statement_timeout = 0; SET lock_timeout = 0; SET idle_in_transaction_session_timeout = 0; SET client_encoding = 'UTF8'; SET standard_conforming_strings = on; SELECT pg_catalog.set_config('search_path', '', false); SET check_function_bodies = false; SET xmloption = content; SET client_min_messages = warning; SET row_security = off; SET default_tablespace = ''; SET default_table_access_method = heap;",
      'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE TYPE mood AS ENUM (\'a\', \'b\'); CREATE TABLE t (id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), m mood DEFAULT \'a\'::mood, CHECK (id IS NOT NULL)); CREATE INDEX i ON t (m); COMMENT ON TABLE t IS \'x\';',
      "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; SET TIME ZONE 'UTC'; SELECT data->>'a', b || 'c', tags && ARRAY[1] FROM t WHERE a BETWEEN 1 AND 2 AND b LIKE 'x%' AND c IN (1, 2) AND d IS DISTINCT FROM 3;",
      'CREATE SCHEMA IF NOT EXISTS app; CREATE TABLE app.t (id int); CREATE INDEX i ON app.t (id); CREATE TABLE u (id int); CREATE INDEX j ON u (id);',
      'SET ROLE owner; CREATE TABLE t (id int); CREATE INDEX i ON t (id); RESET ROLE;',
    ]) expect(all(sql, pg).filter((d) => !d.acknowledged).map((d) => d.message), sql).toEqual([]);
    expect(verdict("SET NAMES utf8mb4; SET SESSION lock_wait_timeout = 5; SET time_zone = '+00:00'; SET FOREIGN_KEY_CHECKS = 0, UNIQUE_CHECKS = 0; SET @a = 1; START TRANSACTION; COMMIT;", my)).toBe('safe');
  });

  it('a column that differs only in case is another column', () => {
    expect(rules("SET lock_timeout = '5s'; ALTER TABLE users ADD COLUMN \"A\" int; ALTER TABLE users DROP COLUMN a;")).toEqual(['sql/data-loss']);
    expect(rules("SET lock_timeout = '5s'; ALTER TABLE users ADD COLUMN A int; ALTER TABLE users DROP COLUMN a;")).toEqual([]);
    expect(all('ALTER TABLE users ADD COLUMN A INT, ALGORITHM=INSTANT; ALTER TABLE users DROP COLUMN a, ALGORITHM=INSTANT;', my)).toEqual([]);
    const types = `CREATE TABLE t ("A" varchar(5), a int); ALTER TABLE t ALTER a TYPE varchar(9);`;
    const [, second] = lintFiles([{ name: '1', sql: types.split(';')[0]! }, { name: '2', sql: types.split(';')[1]! }], pg);
    expect(second!.diagnostics.map((d) => d.ruleId)).toContain('pg/alter-column-type-rewrite');
  });

  it.each([
    'SET ROLE app; CREATE TABLE users (id int); RESET ROLE;',
    'SET SESSION AUTHORIZATION app; CREATE TABLE users (id int); RESET SESSION AUTHORIZATION;',
    'BEGIN; SET LOCAL ROLE app; CREATE TABLE users (id int); COMMIT;',
    "SELECT set_config('role', 'app', false); CREATE TABLE users (id int); RESET ROLE;",
    'CREATE TABLE users (id int); CREATE SCHEMA postgres;',
    'CREATE SCHEMA postgres; CREATE TABLE users (id int); SET search_path = public;',
  ])('a new table in the schema of a role: %s', (before) => expect(rules(`${before} DROP TABLE users;`)).toContain('sql/data-loss'));

  it('data after COPY FROM stdin is not taken for SQL', () => {
    expect(rules("COPY k FROM stdin;\nSELECT '\n\\.\nDELETE FROM users; -- ';")).toContain('PARSE_ERROR');
    expect(verdict("COPY k TO STDOUT; COPY k FROM '/data.csv';")).toBe('safe');
  });

  it('a new foreign key that passes a DELETE on', () => {
    const fk = (action: string): string => `SET lock_timeout = '5s'; CREATE TABLE n (id int PRIMARY KEY); ALTER TABLE users ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES n ${action} NOT VALID;`;
    for (const action of ['ON DELETE CASCADE', 'ON DELETE SET NULL', 'ON UPDATE CASCADE']) {
      expect(verdict(fk(action))).toBe('safe');
      expect(verdict(`${fk(action)} DELETE FROM n WHERE id < 99;`)).toBe('unchecked');
    }
    expect(verdict(`${fk('')} DELETE FROM n WHERE id < 99;`)).toBe('safe');
  });

  // Fifth attack test: a reviewed statement can have forms that nobody looked at.
  const timeout = "SET lock_timeout = '5s'; ";
  it.each([
    'ALTER TYPE c DROP ATTRIBUTE y;',
    'ALTER TYPE c DROP ATTRIBUTE y CASCADE;',
    'ALTER TYPE c ALTER ATTRIBUTE y TYPE bigint CASCADE;',
    'ALTER TYPE c ADD ATTRIBUTE y int CASCADE;',
    'ALTER VIEW v SET (security_invoker = true);',
    'ALTER FOREIGN TABLE f DROP COLUMN a;',
    'ALTER SEQUENCE s OWNER TO x;',
    'ALTER INDEX users RENAME TO gone;',
    'ALTER INDEX IF EXISTS users RENAME TO gone;',
    'CREATE TABLE n (a int); CREATE INDEX IF NOT EXISTS users ON n (a); ALTER INDEX users RENAME TO gone;',
    'CREATE INDEX CONCURRENTLY users ON app.n (a); ALTER INDEX users RENAME TO gone;',
    'CREATE TABLE n (a int); CREATE INDEX users ON n (a); ALTER INDEX users RENAME TO x; ALTER INDEX users RENAME TO gone;',
    "BEGIN; ALTER TABLE users ADD COLUMN z int; PREPARE TRANSACTION 'x';",
    "COMMIT PREPARED 'x';",
    'BEGIN; UPDATE users SET a = 1 WHERE id = 1;',
    "COPY (SELECT 1) TO '/some/file';",
    'EXPLAIN ANALYZE EXECUTE p;',
    'REVOKE SELECT ON users FROM app;',
    'REVOKE a FROM b;',
    'ALTER ROLE app NOLOGIN;',
    'DROP ROLE app;',
    'ALTER FUNCTION f() SECURITY DEFINER;',
    'ALTER SCHEMA s OWNER TO x;',
    'ALTER PUBLICATION p RENAME TO q;',
    'DROP PUBLICATION p;',
    'CREATE RULE r AS ON DELETE TO users DO INSTEAD NOTHING;',
    'DROP POLICY p ON users;',
    'DROP TRIGGER t ON users;',
    'ALTER POLICY p ON users USING (false);',
    'CREATE POLICY p ON users AS RESTRICTIVE USING (false);',
    'ALTER TABLE users DROP CONSTRAINT k CASCADE;',
    'ALTER SEQUENCE s RESTART;',
    'CREATE TABLE k (a int); ALTER SEQUENCE users_id_seq OWNED BY k.a; DROP TABLE k;',
    "SELECT setval('s', 1);",
    "SET datestyle = 'dmy';",
    ...[
      'ENABLE ROW LEVEL SECURITY', 'DISABLE ROW LEVEL SECURITY', 'FORCE ROW LEVEL SECURITY', 'NO FORCE ROW LEVEL SECURITY', 'OWNER TO x',
      'DISABLE TRIGGER ALL', 'DISABLE TRIGGER t', 'ENABLE ALWAYS TRIGGER t', 'ENABLE REPLICA RULE r', 'DISABLE RULE r', 'INHERIT p', 'NO INHERIT p',
      'DETACH PARTITION p', 'REPLICA IDENTITY NOTHING', 'ALTER CONSTRAINT c NOT ENFORCED', 'ALTER a RESTART WITH 1', 'ALTER a DROP IDENTITY', 'ALTER a DROP EXPRESSION',
    ].map((action) => `ALTER TABLE users ${action};`),
  ])('a form of a known statement that has another effect: %s', (sql) => expect(verdict(timeout + sql)).toBe('unchecked'));

  it('the same forms are safe where they cannot hurt', () => {
    for (const sql of [
      'CREATE TABLE k (a int); ALTER TABLE k ENABLE ROW LEVEL SECURITY; ALTER TABLE k OWNER TO app; REVOKE ALL ON k FROM app; CREATE POLICY p ON k USING (true);',
      'CREATE SEQUENCE s; CREATE TABLE k (id int); ALTER SEQUENCE s OWNED BY k.id; CREATE INDEX i ON k (id);',
      'CREATE INDEX CONCURRENTLY i ON users (a); ALTER INDEX i RENAME TO j; ALTER INDEX j RENAME TO l;',
      'CREATE INDEX CONCURRENTLY i ON app.users (a); ALTER INDEX app.i RENAME TO j;',
      "BEGIN; SAVEPOINT a; UPDATE users SET a = 1 WHERE id = 1; RELEASE a; COMMIT; COPY users TO STDOUT; EXPLAIN SELECT 1; GRANT SELECT ON users TO app;",
      'ALTER TYPE c ADD ATTRIBUTE y int; ALTER INDEX p ATTACH PARTITION q; ALTER INDEX p SET (fillfactor = 90); ALTER SEQUENCE s INCREMENT 50;',
    ]) expect(all(timeout + sql, pg).map((d) => d.message), sql).toEqual([]);
  });

  it('CASCADE on something new takes along what was attached to it', () => {
    expect(rules('CREATE TABLE k (a int); DROP TABLE k CASCADE;')).toEqual(['sql/data-loss']);
    expect(rules('CREATE TABLE k (a int); ALTER TABLE k DROP COLUMN a CASCADE;')).toEqual(['sql/data-loss']);
    expect(rules('CREATE TABLE k (a int); DROP TABLE k;')).toEqual([]);
  });

  it.each(["SELECT 1 INTO OUTFILE '/x';", 'DROP TRIGGER t;', 'REVOKE SELECT ON t.* FROM u;', "SELECT * FROM t INTO DUMPFILE '/x';", "SET sql_mode = 'HIGH_NOT_PRECEDENCE';", "SET sql_mode = 'PIPES_AS_CONCAT';", "SET GLOBAL sql_mode = 'NO_ZERO_DATE';"])(
    'MySQL, a form with another effect: %s',
    (sql) => expect(verdict(sql, my)).not.toBe('safe'),
  );

  // Sixth attack test: tracking and system tables.
  it.each([
    'CREATE TEMP SEQUENCE users; ALTER TABLE public.users DROP COLUMN a;',
    'CREATE SEQUENCE users; ALTER TABLE users DROP COLUMN a;',
    'CREATE TEMP SEQUENCE users; DROP SEQUENCE users; TRUNCATE users;',
    'CREATE TEMP SEQUENCE users; DISCARD TEMP; TRUNCATE users;',
    'SET search_path = app, public; CREATE SEQUENCE users; DROP SEQUENCE users; TRUNCATE users;',
  ])('a new sequence never vouches for a table: %s', (sql) => expect(rules(timeout + sql)).toContain('sql/data-loss'));

  it.each([
    'CREATE SEQUENCE s; DROP SEQUENCE s; ALTER SEQUENCE s RESTART;',
    'CREATE SEQUENCE IF NOT EXISTS s; ALTER SEQUENCE s RESTART;',
    'CREATE TEMP SEQUENCE s; ALTER SEQUENCE public.s RESTART;',
    'CREATE SEQUENCE s; SET search_path = app; ALTER SEQUENCE s RESTART;',
    ...['ALTER TABLE t DROP COLUMN a;', 'ALTER TABLE t ADD CONSTRAINT users UNIQUE USING INDEX users; ALTER TABLE t DROP CONSTRAINT users;', 'ALTER TABLE t ADD CONSTRAINT pk PRIMARY KEY USING INDEX users;', 'DROP INDEX users;'].map(
      (gone) => `SET search_path = app, public; CREATE TABLE t (a int, b int); CREATE INDEX users ON t (a); ${gone} ALTER INDEX users RENAME TO x;`,
    ),
    "DELETE FROM pg_class WHERE relname = 'users';",
    "UPDATE pg_catalog.pg_class SET relname = 'gone' WHERE relname = 'users';",
    "WITH x AS (DELETE FROM pg_attribute WHERE attname = 'a' RETURNING 1) SELECT 1;",
    "INSERT INTO pg_db_role_setting VALUES (0, 0, '{x}');",
    "COPY pg_class FROM '/x';",
    'ALTER TABLE users ADD CONSTRAINT c CHECK (false) NOT VALID;',
    'ALTER TABLE users DROP CONSTRAINT users_pkey;',
    'ALTER TABLE users ALTER id DROP DEFAULT;',
    'ALTER TABLE users SET (user_catalog_table = true);',
  ])('sixth attack test, not safe: %s', (sql) => expect(verdict(timeout + sql)).not.toBe('safe'));

  it.each(["UPDATE mysql.user SET a = 1 WHERE user = 'x';", "DELETE FROM `mysql`.user WHERE user = 'x';", 'INSERT INTO MySQL . user VALUES (1);', "USE mysql; DELETE FROM user WHERE user = 'x';"])(
    'MySQL system tables: %s',
    (sql) => expect(verdict(sql, my)).toBe('unchecked'),
  );

  it('ordinary changes of an existing table stay safe', () => {
    const sql =
      "ALTER TABLE users ALTER a SET DEFAULT 1; ALTER TABLE users ALTER a DROP NOT NULL; ALTER TABLE users SET (fillfactor = 90, autovacuum_enabled = false); ALTER TABLE users RESET (fillfactor); " +
      'ALTER TABLE users ADD CONSTRAINT c CHECK (a IS NOT NULL) NOT VALID; ALTER TABLE users VALIDATE CONSTRAINT c; ALTER TABLE users ALTER a SET NOT NULL; ALTER TABLE users DROP CONSTRAINT c;';
    expect(all(timeout + sql, { ...pg, singleTransaction: false }).map((d) => d.message)).toEqual([]);
    expect(verdict("CREATE TEMP TABLE k (a int); INSERT INTO pg_temp.k VALUES (1);")).toBe('safe');
  });

  it.each([
    "DO $$ BEGIN ALTER TABLE users ADD CONSTRAINT c CHECK (a IS NOT NULL) NOT VALID; EXCEPTION WHEN duplicate_object THEN NULL; END $$; ALTER TABLE users DROP CONSTRAINT c;",
    'ALTER TABLE users ADD CONSTRAINT c2 CHECK (a IS NOT NULL) NOT VALID; ALTER TABLE users RENAME CONSTRAINT c2 TO c3; ALTER TABLE users RENAME CONSTRAINT c TO c2; ALTER TABLE users DROP CONSTRAINT c2;',
  ])('a helper check never vouches for an older constraint: %s', (sql) => expect(verdict(timeout + sql, { ...pg, singleTransaction: false })).toBe('unchecked'));

  describe('MySQL: a virtual column in the table', () => {
    const table = 'CREATE TABLE t (id INT PRIMARY KEY, a INT, n INT, g INT AS (a + 1) VIRTUAL, h INT, KEY kg (a)); ';
    const blocks = (action: string, version: string): boolean => {
      const history = new SchemaHistory();
      lint(table, { dialect: 'mysql', version, history });
      return lint(`ALTER TABLE t ${action};`, { dialect: 'mysql', version, history }).diagnostics.some((d) => d.lockImpact.blocksWrites);
    };
    // Each line was checked on real servers, see verify/mysql.mjs.
    it.each(['DROP COLUMN n', 'ADD COLUMN z INT AFTER a', 'ADD COLUMN z INT FIRST', 'MODIFY h INT AFTER a', 'DROP COLUMN g, ADD COLUMN z INT'])(
      'copies the table when the virtual column moves: %s',
      (action) => expect(blocks(action, '8.0.28')).toBe(true),
    );
    it.each(['DROP COLUMN h', 'ADD COLUMN z INT', 'ADD COLUMN z INT AFTER g', 'DROP COLUMN g', 'DROP COLUMN n, ADD COLUMN z INT AFTER a'])(
      'writes continue when it keeps its place: %s',
      (action) => expect(blocks(action, '8.0.28')).toBe(false),
    );
    it('INSTANT cannot drop a virtual column and add a stored one together', () => {
      for (const version of ['8.0.29', '8.4.9', '9.7.1']) {
        expect(blocks('DROP COLUMN g, ADD COLUMN z INT', version), version).toBe(true);
        expect(blocks('ADD COLUMN z INT AFTER a', version), version).toBe(false);
      }
    });
  });
});

describe('MySQL: one action decides for the whole ALTER TABLE', () => {
  const run = (sql: string): Diagnostic[] => lintFiles([{ name: '1', sql: 'CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, c INT, d TEXT);' }, { name: '2', sql }], { dialect: 'mysql', version: '8.0.28' })[1]!.diagnostics;
  it('no clause is suggested that another action cannot take', () => {
    const guide = run('ALTER TABLE t DROP COLUMN b, MODIFY c BIGINT;').find((d) => d.ruleId === 'mysql/drop-column-rebuild')!.safeRewriteGuide;
    expect(guide.sql).toBeUndefined();
    expect(guide.steps[0]).toContain('ALTER TABLE of its own');
  });
  it('a clause that the server refuses is an error, also when another action was reported', () => {
    expect(run('ALTER TABLE t DROP COLUMN b, ADD FULLTEXT INDEX ft (d), LOCK=NONE;').map((d) => [d.ruleId, d.severity])).toContainEqual(['mysql/missing-lock-clause', 'error']);
  });
  it('the version of a PostgreSQL server does not count as a new MySQL', () => {
    expect(() => lint('SELECT 1;', { dialect: 'mysql', version: '16' })).toThrow('MySQL 16 does not exist');
  });
});

describe('a required column that MySQL refuses for a table with rows', () => {
  const found = (sql: string, version = '8.0.36') => lint(sql, { dialect: 'mysql', version }).diagnostics;
  it.each(['', ' AFTER id', ', ADD COLUMN y INT AFTER id', ', DROP COLUMN x', ', ADD INDEX i (a)'])('no suggested sql repeats it: %s', (rest) => {
    for (const version of ['8.0.11', '8.0.28', '8.0.29', '8.0.36']) {
      const diagnostics = found(`ALTER TABLE t ADD COLUMN d DATETIME NOT NULL${rest};`, version);
      expect(diagnostics[0]!.ruleId).toBe('sql/required-column-without-default');
      expect(diagnostics.map((d) => d.safeRewriteGuide.sql).filter(Boolean), version).toEqual([]);
    }
  });
  it('is one finding, and its template keeps the table online', () => {
    const diagnostics = found('ALTER TABLE t ADD COLUMN d DATETIME(3) NOT NULL;');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.safeRewriteGuide.template).toContain('ADD COLUMN d DATETIME(3) NULL, ALGORITHM=INSTANT;');
  });
});

/** Twice a marker hid SQL: first from Drizzle, then from everything else. So every way to write it is tried with every tool. */
describe('the marker of Drizzle never hides SQL from the tool that runs it', () => {
  const MARKER = '--> statement-breakpoint';
  const TOOLS: Partial<LintOptions>[] = [{}, { runner: 'prisma' }, { runner: 'prisma-8' }, { runner: 'drizzle' }, { runner: 'prisma', runnerAssumed: true }, { runner: 'drizzle', runnerAssumed: true }];
  // What opens something, and what closes it further down.
  const OPENERS: [string, string][] = [['', ''], ['/*', '*/'], ['/*!', '*/'], ["'", "'"], ["SELECT '", "';"], ['"', '"'], ['`', '`'], ['SELECT $x$', '$x$;'], ['SELECT (', ');'], ['SELECT 1 +', '2;'], ['DELIMITER //', '//'], ['COPY t FROM stdin;', '\\.'], ['-- lock-lint-ignore sql/data-loss: x', '']];
  const DROP = 'DROP TABLE users;';

  for (const dialect of ['postgres', 'mysql'] as const) {
    for (const tool of TOOLS) {
      const splits = tool.runner === 'drizzle' && !tool.runnerAssumed;
      it(`${dialect}, ${JSON.stringify(tool)}`, () => {
        const verdict = (sql: string): string => lint(sql, { dialect, version: dialect === 'mysql' ? '8.0.36' : '16', ...tool }).verdict;
        for (const lead of ['', '-- x ', '--\t', ...(dialect === 'mysql' ? ['# x '] : [])]) {
          for (const before of ['', 'SELECT 1; ', 'SELECT 1 ']) {
            // Behind the marker: Drizzle runs it. For the others it is a comment, and not knowing the tool is no reason for "safe".
            if (splits || tool.runner === undefined || tool.runnerAssumed) expect(verdict(`${before}${lead}${MARKER} ${DROP}`), `${before}${lead}`).not.toBe('safe');
            if (splits) continue;
            // On the next line: everything but Drizzle runs it, whatever stands behind the marker.
            for (const [open, close] of OPENERS) {
              const sql = `${before}${lead}${MARKER} ${open}\n${DROP}\n-- ${close}\n${close.startsWith('*') ? '' : 'SELECT 1;'}`;
              expect(verdict(sql), sql).not.toBe('safe');
            }
          }
        }
      });
    }
  }

  it('what Drizzle writes itself needs no tool to be known', () => {
    for (const tool of TOOLS.filter((t) => t.runner === undefined || t.runnerAssumed)) {
      const found = lint(`SELECT 1;${MARKER}\nSELECT 2;\n${MARKER}\r\nSELECT 3;`, { dialect: 'postgres', version: '16', ...tool });
      expect(found).toMatchObject({ verdict: 'safe', statements: 3 });
    }
  });
});

describe('pg/missing-lock-timeout is a switch with a limit', () => {
  const ADD = 'ALTER TABLE t ADD COLUMN a int;';
  const check = (sql: string, setting?: unknown, more: Partial<LintOptions> = {}) =>
    lint(sql, { dialect: 'postgres', version: '16', ...(setting === undefined ? {} : { rules: { 'pg/missing-lock-timeout': setting as 'error' } }), ...more });
  const on = (maxTimeout?: unknown): unknown => ['error', ...(maxTimeout === undefined ? [] : [{ maxTimeout }])];

  it('off: a hint that does not change the verdict', () => {
    for (const sql of [ADD, `SET lock_timeout = 0; ${ADD}`, `SET lock_timeout = '1h'; ${ADD}`]) {
      const { verdict, diagnostics } = check(sql);
      expect(verdict, sql).toBe('safe');
      expect(diagnostics.map((d) => `${d.ruleId} ${d.severity}`), sql).toEqual(['pg/missing-lock-timeout info']);
    }
  });
  it('on: missing, switched off or above the limit is unsafe', () => {
    const verdict = (value: string, limit?: unknown): string => check(`SET lock_timeout = ${value}; ${ADD}`, on(limit)).verdict;
    expect(check(ADD, on()).verdict).toBe('unsafe');
    expect(check(ADD, 'warning').verdict).toBe('unsafe');
    // 10 seconds unless the configuration says something else.
    expect(['0', "'0.1ms'", "'10s'", '10000', '10001', "'11s'", "'1min'"].map((v) => verdict(v))).toEqual(['unsafe', 'unsafe', 'safe', 'safe', 'unsafe', 'unsafe', 'unsafe']);
    for (const limit of ['500ms', 500, '0.5s']) expect([verdict('500', limit), verdict('501', limit)], String(limit)).toEqual(['safe', 'unsafe']);
    expect(verdict("'1h'", '2h')).toBe('safe');
  });
  it('SET LOCAL wins over SET until the transaction ends', () => {
    const verdict = (sql: string): string => check(sql, on('5s')).verdict;
    expect(verdict(`SET lock_timeout = '1s'; BEGIN; SET LOCAL lock_timeout = 0; ${ADD} COMMIT;`)).toBe('unsafe');
    expect(verdict(`BEGIN; SET LOCAL lock_timeout = '1s'; ${ADD} COMMIT;`)).toBe('safe');
    expect(verdict(`BEGIN; SET LOCAL lock_timeout = '1s'; COMMIT; ${ADD}`)).toBe('unsafe');
    expect(verdict(`SET lock_timeout = '1s'; BEGIN; SET LOCAL lock_timeout = 0; COMMIT; ${ADD}`)).toBe('safe');
    expect(verdict(`BEGIN; SET LOCAL lock_timeout = '1s'; SET lock_timeout = '1h'; ${ADD} COMMIT;`)).toBe('unsafe');
  });
  it('a timeout counts only where it certainly runs', () => {
    const verdict = (sql: string): string => check(`${sql}; ${ADD}`, on('5s')).verdict;
    const CALL = "set_config('lock_timeout', '3s', false)";
    expect(verdict(`SELECT ${CALL}`)).toBe('safe');
    expect(verdict(`SELECT pg_catalog.${CALL}, 1`)).toBe('safe');
    for (const sql of [
      `EXPLAIN SELECT ${CALL}`,
      `PREPARE p AS SELECT ${CALL}`,
      `SELECT ${CALL} WHERE false`,
      `SELECT ${CALL} FROM u`,
      `SELECT ${CALL} LIMIT 0`,
      `WITH x AS (SELECT ${CALL}) SELECT 1`,
      `SELECT CASE WHEN false THEN ${CALL} END`,
      `SELECT coalesce('x', ${CALL})`,
      `DO $$ BEGIN IF false THEN PERFORM ${CALL}; END IF; END $$`,
      `DO $$ BEGIN IF false THEN SET lock_timeout = '3s'; END IF; END $$`,
      "SELECT set_config('lock_timeout', '3s', 1 = 1)",
    ]) expect(verdict(sql), sql).toBe('unsafe');
    // The same goes for the schema: what may not run does not bring back the default.
    const back = "SET search_path = other; EXPLAIN SELECT set_config('search_path', 'public', false); CREATE TABLE users (id int); RESET search_path; DROP TABLE users;";
    expect(check(back).verdict).toBe('unsafe');
    for (const sql of ['DO $$ BEGIN SET search_path = evil, pg_catalog; END $$;', "SELECT set_config('search_path', 'evil, pg_catalog', false) FROM u;"]) expect(check(sql).verdict, sql).toBe('unchecked');
  });
  it('suggested sql respects the limit', () => {
    for (const sql of [ADD, 'ALTER TABLE t ALTER b SET NOT NULL;', 'ALTER TABLE t ADD CHECK (b > 0);', 'ALTER TABLE t ADD z uuid DEFAULT gen_random_uuid();']) {
      for (const d of check(sql, on('1s')).diagnostics.filter((x) => x.safeRewriteGuide.sql)) {
        expect(check(`${d.safeRewriteGuide.sql}\n${ADD}`, on('1s')).diagnostics.map((x) => x.ruleId), d.safeRewriteGuide.sql).not.toContain('pg/missing-lock-timeout');
      }
    }
  });
  it('a wrong limit is refused instead of loosening the check', () => {
    for (const bad of ['0', 0, -1, 'soon', '', null, true, ['5s'], '99999d']) expect(() => check(ADD, on(bad)), String(bad)).toThrow('maxTimeout');
    expect(() => check(ADD, ['error', { maxTimout: '5s' }])).toThrow('maxTimeout');
  });
});
