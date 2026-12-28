import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initialize, lint, lintFiles, type LintOptions, type LintResult, type Runner } from '../src/index.js';
import { chooseSets, findMigrations, finishResult, loadMigrations, selectMigrations } from '../src/node/index.js';
import { sqlOfOps } from '../src/node/project.js';

const PROJECTS = fileURLToPath(new URL('./projects', import.meta.url));
const show = (p: string): string => p;
beforeAll(initialize);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lock-lint-project-'));
});
const file = (name: string, content = ''): void => {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), content);
};
const copy = (project: string, to = '.'): void => cpSync(join(PROJECTS, project), join(root, to), { recursive: true });

function check(directory: string, options: Partial<LintOptions> = {}, last?: number): (LintResult & { name: string })[] {
  const { sets } = chooseSets(findMigrations(directory), options.dialect, show);
  return sets.flatMap((set) => {
    const files = loadMigrations(selectMigrations(set.files, last === undefined ? {} : { last }), { fileBytes: 1e7 }, (p) => relative(directory, p));
    const reported = files.filter((f) => !f.historyOnly);
    return lintFiles(files, { ...options, dialect: set.dialect, runner: set.runner }).map((r, i) => ({ name: reported[i]!.name, ...finishResult(r, reported[i]!) }));
  });
}

describe('generated projects are recognized', () => {
  it.each([
    ['prisma-6-postgresql', 'Prisma', 'postgres', 'prisma', 'prisma/migrations', ['20261227151442_init', '20261228000000_change']],
    ['prisma-6-mysql', 'Prisma', 'mysql', 'prisma', 'prisma/migrations', ['20261227151444_init', '20261228000000_change']],
    ['prisma-7', 'Prisma', 'postgres', 'prisma', 'db/migrations', ['20261227151546_init']],
    ['prisma-8', 'Prisma', 'postgres', 'prisma-8', 'migrations/app', ['20261227T1515_init', '20261227T1548_change']],
    ['drizzle-postgresql', 'Drizzle', 'postgres', 'drizzle', 'drizzle', ['0000_init.sql', '0001_change.sql', '0002_dropbody.sql']],
    ['drizzle-mysql', 'Drizzle', 'mysql', 'drizzle', 'drizzle', ['0000_init.sql', '0001_change.sql', '0002_dropbody.sql']],
    ['drizzle-1-postgresql', 'Drizzle', 'postgres', 'drizzle', 'drizzle', ['20261227151450_init', '20261227151510_change', '20261227151511_dropbody']],
    ['drizzle-1-mysql', 'Drizzle', 'mysql', 'drizzle', 'drizzle', ['20261227151451_init', '20261227151512_change', '20261227151512_dropbody']],
  ])('%s', (project, tool, dialect, runner, directory, names) => {
    const scan = findMigrations(join(PROJECTS, project));
    expect(scan.sets).toHaveLength(1);
    const [set] = scan.sets;
    expect(set).toMatchObject({ tool, dialect, runner });
    expect(relative(join(PROJECTS, project), set!.directory)).toBe(directory);
    expect(set!.files.map((f) => (f.path.endsWith('ion.sql') || f.path.endsWith('ops.json') ? basename(dirname(f.path)) : basename(f.path)))).toEqual(names);
    expect(set!.files.every((f) => f.problem === undefined)).toBe(true);
    // The first migration only creates tables, and every later one has something to say.
    const results = check(join(PROJECTS, project), { version: dialect === 'mysql' ? '8.0.36' : '16' });
    expect(results.map((r) => r.verdict)).toEqual(names.map((_, i) => (i === 0 ? 'safe' : 'unsafe')));
  });

  it('several in one repository, without node_modules, hidden and built files', () => {
    copy('prisma-7', 'packages/api');
    copy('drizzle-postgresql', 'packages/web');
    for (const skipped of ['node_modules/x', '.cache', 'packages/web/dist']) copy('prisma-7', skipped);
    expect(findMigrations(root).sets.map((s) => relative(root, s.directory))).toEqual(['packages/api/db/migrations', 'packages/web/drizzle']);
  });

  it('Prisma without its lock file needs a dialect', () => {
    copy('prisma-7');
    rmSync(join(root, 'db/migrations/migration_lock.toml'));
    expect(() => check(root)).toThrow('does not say for which database');
    expect(check(root, { dialect: 'postgres' })[0]!.verdict).toBe('safe');
  });
});

describe('nothing passes silently', () => {
  it('says why there is nothing to check', () => {
    expect(() => check(root)).toThrow('No migrations of Prisma or Drizzle found.');
    file('prisma/schema.prisma');
    expect(() => check(root)).toThrow('prisma migrate dev');
    rmSync(join(root, 'prisma'), { recursive: true });
    file('drizzle.config.ts');
    expect(() => check(root)).toThrow('drizzle-kit generate');
  });

  it('other databases, two databases, or another one than asked for', () => {
    copy('prisma-7', 'a');
    file('a/db/migrations/migration_lock.toml', 'provider = "sqlite"\n');
    expect(() => check(root)).toThrow('is for sqlite, which is not supported. Nothing was checked.');
    file('a/db/migrations/migration_lock.toml', 'provider = "hunter2"\n');
    expect(() => check(root)).toThrow('is for another database');
    copy('drizzle-mysql', 'b');
    expect(chooseSets(findMigrations(root), undefined, show).skipped).toHaveLength(1);
    expect(() => check(root, { dialect: 'postgres' })).toThrow('Nothing was checked');
    copy('drizzle-postgresql', 'c');
    expect(() => check(root)).toThrow('for MySQL and for PostgreSQL');
    expect(check(root, { dialect: 'mysql' }).every((r) => r.dialect === 'mysql')).toBe(true);
  });

  it('Drizzle: a journal entry without file, a file without entry, and a tag that is a path', () => {
    copy('drizzle-postgresql');
    file('outside.sql', 'DROP TABLE hunter2;');
    const journal = join(root, 'drizzle/meta/_journal.json');
    const content = JSON.parse(readFileSync(journal, 'utf8'));
    file('drizzle/by-hand.sql', 'DROP TABLE users;');
    content.entries[1].tag = '../outside';
    writeFileSync(journal, JSON.stringify(content));
    const results = check(root, {}, 1);
    expect(results.map((r) => [r.name, r.verdict])).toEqual([
      ['drizzle/meta/_journal.json', 'unsafe'],
      ['drizzle/by-hand.sql', 'unsafe'],
    ]);
    expect(JSON.stringify(check(root))).not.toContain('hunter2');
    expect(check(root).map((r) => r.name)).toContain('drizzle/0001_change.sql');
  });

  it('links are reported and not followed', () => {
    copy('prisma-7');
    copy('prisma-7', '../' + basename(root) + '-elsewhere');
    symlinkSync(`${root}-elsewhere/db/migrations/20261227151546_init`, join(root, 'db/migrations/20270101000000_link'));
    const results = check(root);
    expect(results.at(-1)!.verdict).toBe('unsafe');
    expect(results.at(-1)!.diagnostics[0]!.safeRewriteGuide.summary).toBe('Symbolic links are not followed.');
    file('db/migrations/20270102000000_lost/notes.txt');
    expect(check(root, {}, 1).map((r) => r.verdict)).toEqual(['unsafe']);
  });

  it('broken generated files stop the check, without quoting them', () => {
    copy('drizzle-postgresql');
    file('drizzle/meta/_journal.json', 'hunter2');
    expect(() => check(root)).toThrow('_journal.json of a migration is not valid JSON.');
    copy('drizzle-mysql', 'x');
    expect(() => findMigrations(root, 3)).toThrow('more than 3 files');
  });

  it('the name of a migration does not make it a "down" migration', () => {
    copy('prisma-7');
    file('db/migrations/20270101000000_tear_down/migration.sql', 'DROP TABLE "User";');
    expect(check(root, {}, 1)[0]!.diagnostics.map((d) => d.ruleId)).toContain('sql/data-loss');
    const [, plain] = lintFiles([{ name: 'a.sql', sql: '' }, { name: 'm/2_tear_down/migration.sql', sql: 'DROP TABLE t;' }], { dialect: 'mysql' });
    expect(plain!.verdict).toBe('unsafe');
  });
});

describe('ops.json of Prisma 8', () => {
  const ops = (...sql: string[]): string => JSON.stringify([{ target: { id: 'postgres' }, precheck: [], execute: sql.map((s) => ({ sql: s })), postcheck: [] }], null, 2);
  const run = (text: string): LintResult => {
    const loaded = { name: 'ops.json', ...sqlOfOps(text) };
    return finishResult(lint(loaded.sql, { dialect: 'postgres', runner: 'prisma-8' }), loaded);
  };

  it('findings name the line in the JSON file', () => {
    const project = join(PROJECTS, 'prisma-8');
    const [change] = check(project, {}, 1);
    const lines = readFileSync(join(project, change!.name), 'utf8').split('\n');
    const at = (rule: string): string | undefined => lines[change!.diagnostics.find((d) => d.ruleId === rule)!.line - 1];
    expect(at('pg/require-concurrent-index')).toContain('"sql": "CREATE INDEX');
    expect(at('sql/data-loss')).toContain('DROP COLUMN');
    // The checks that Prisma adds are queries of the catalog, and no reason to complain.
    expect(change!.diagnostics.map((d) => d.ruleId).sort()).toEqual(['pg/missing-lock-timeout', 'pg/require-concurrent-index', 'sql/data-loss']);
  });

  it('a comment, a missing semicolon or an open quote does not hide the next statement', () => {
    const drop = 'DROP TABLE users';
    for (const first of ['SELECT 1 -- x', 'SELECT 1', 'SELECT 1;', '']) expect(run(ops(first, drop)).diagnostics.map((d) => d.ruleId), first).toContain('sql/data-loss');
    for (const first of ['SELECT 1 /* x', "SELECT 'x", 'SELECT "x', 'SELECT $a$', 'COPY t FROM stdin;']) expect(run(ops(first, drop)).verdict, first).not.toBe('safe');
  });

  it.each([
    ['[]', 'holds no operations'],
    ['{}', 'format'],
    ['hunter2', 'not valid JSON'],
    ['[null]', 'format'],
    [ops('SELECT 1').replace('"postgres"', '"mongo"'), 'format'],
    [ops('SELECT 1').replace('"sql"', '"SQL"'), 'format'],
    [ops('SELECT 1').replace('"postcheck"', '"after"'), 'format'],
  ])('not checked: %s', (text, why) => {
    const result = run(text);
    expect(result.verdict).toBe('unsafe');
    expect(result.diagnostics[0]!.safeRewriteGuide.summary).toContain(why);
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('the checks before and after a step run too', () => {
    const text = ops('SELECT 1').replace('"postcheck": []', '"postcheck": [{ "sql": "DROP TABLE users" }]');
    expect(run(text).diagnostics.map((d) => d.ruleId)).toContain('sql/data-loss');
  });

  it('a large file with unusual escapes is read in a moment', () => {
    const text = ops(...Array.from({ length: 30_000 }, (_, i) => `SELECT ${i} AS "é"`)).replaceAll('é', '\\u00e9');
    const start = Date.now();
    expect(sqlOfOps(text).sql).toContain('29999');
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it('runs along the chain when two names have the same minute', () => {
    const add = (name: string, from: string | null, to: string): void => {
      file(`m/${name}/migration.json`, JSON.stringify({ from, to }));
      file(`m/${name}/ops.json`, ops('SELECT 1'));
    };
    add('20260101T0000_a', 'y', 'z');
    add('20260101T0000_b', 'x', 'y');
    add('20260101T0000_c', null, 'x');
    expect(findMigrations(root).sets[0]!.files.map((f) => basename(dirname(f.path)).at(-1))).toEqual(['c', 'b', 'a']);
  });
});

describe('transactions of the tool', () => {
  const lintAs = (runner: Runner, sql: string, options: Partial<LintOptions> = {}): LintResult => lint(sql, { dialect: 'postgres', version: '16', runner, ...options });
  const CONCURRENT = 'CREATE INDEX CONCURRENTLY i ON users (a);';

  it('Prisma: CONCURRENTLY works alone in its file only', () => {
    expect(lintAs('prisma', CONCURRENT).verdict).toBe('safe');
    expect(lintAs('prisma', `-- CreateIndex\n${CONCURRENT}\n`).verdict).toBe('safe');
    for (const sql of [`SET lock_timeout = '5s'; ${CONCURRENT}`, `BEGIN; COMMIT; ${CONCURRENT}`, `-- atlas:txmode none\nSELECT 1; ${CONCURRENT}`]) expect(lintAs('prisma', sql).verdict, sql).toBe('unsafe');
  });
  it('Drizzle and Prisma 8: it never works', () => {
    for (const runner of ['drizzle', 'prisma-8'] as const) {
      const { diagnostics } = lintAs(runner, CONCURRENT);
      expect(diagnostics.map((d) => d.ruleId)).toEqual(['pg/require-concurrent-index']);
      expect(diagnostics[0]!.safeRewriteGuide.steps.join()).toContain('by hand before you deploy');
    }
  });
  it('a lock is held until the end of the file', () => {
    const sql = "SET lock_timeout = '5s'; ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c;";
    for (const runner of ['prisma', 'prisma-8', 'drizzle'] as const) expect(lintAs(runner, sql).diagnostics.map((d) => [d.ruleId, d.severity])).toEqual([['pg/long-lock-in-transaction', 'error']]);
  });
  it('singleTransaction wins, and MySQL has no such transactions', () => {
    expect(lintAs('drizzle', CONCURRENT, { singleTransaction: false }).verdict).toBe('safe');
    expect(lint('SELECT 1;', { dialect: 'mysql', runner: 'drizzle' }).verdict).toBe('safe');
  });
});

it('no project file is ever loaded as code', () => {
  const source = readdirSync(fileURLToPath(new URL('../src/node', import.meta.url))).map((f) => readFileSync(new URL(`../src/node/${f}`, import.meta.url), 'utf8'));
  for (const text of source) expect(text).not.toMatch(/\bimport\(|\brequire\(|createRequire|node:vm|\beval\(/);
});

describe('attack test before the release', () => {
  it('a stray file further up does not hide the real migrations', () => {
    copy('prisma-7', 'app');
    file('migration_lock.toml', 'provider = "postgresql"\n');
    file('docs/migration.sql', 'SELECT 1;');
    file('20260101_x/migration.sql', 'SELECT 1;');
    file('app/db/migrations/tenant/migrations/migration_lock.toml', 'provider = "postgresql"\n');
    file('app/db/migrations/tenant/migrations/1_bad/migration.sql', 'DROP TABLE users;');
    expect(findMigrations(root).sets.map((s) => relative(root, s.directory))).toEqual(['', 'app/db/migrations', 'app/db/migrations/tenant/migrations']);
    expect(check(root).map((r) => r.verdict)).toContain('unsafe');
  });

  it.each(['CREATE TABLE k(x int);--> statement-breakpoint DROP TABLE users;', 'SELECT 1; -- x --> statement-breakpoint DROP TABLE users;', 'SELECT 1; -- a --> statement-breakpoint -- b --> statement-breakpoint DROP TABLE users;'])(
    'Drizzle runs what follows its marker: %s',
    (sql) => {
      copy('drizzle-1-postgresql');
      file('drizzle/20270101000000_x/migration.sql', sql);
      file('drizzle/20270101000000_x/snapshot.json', '{}');
      expect(check(root, {}, 1)[0]!.diagnostics.map((d) => d.ruleId)).toContain('sql/data-loss');
    },
  );

  it.skipIf(process.getuid?.() === 0)('a directory that cannot be read is named, and the rest is checked', () => {
    copy('prisma-7');
    file('data/pg/x');
    chmodSync(join(root, 'data/pg'), 0);
    const { skipped, sets } = chooseSets(findMigrations(root), undefined, (p) => relative(root, p));
    chmodSync(join(root, 'data/pg'), 0o700);
    expect(sets).toHaveLength(1);
    expect(skipped).toEqual(['data/pg was not searched: it cannot be read.']);
  });

  it('large JSON files are refused before they are parsed', () => {
    copy('prisma-8');
    const big = ' '.repeat(10_000_000);
    for (let i = 10; i < 22; i++) {
      file(`migrations/app/20270101T00${i}_x/ops.json`, `[]${big}`);
      file(`migrations/app/20270101T00${i}_x/migration.json`, `{}${big}`);
    }
    const start = Date.now();
    expect(() => check(root)).toThrow('larger than');
    expect(Date.now() - start).toBeLessThan(3000);
  });

  it('a snapshot of any size names its database', () => {
    copy('drizzle-1-mysql');
    file('drizzle/20261227151451_init/snapshot.json', `{ "version": "6", "dialect": "mysql", "x": "${'x'.repeat(30_000_000)}" }`);
    expect(findMigrations(root).sets[0]!.dialect).toBe('mysql');
  });

  it('a lock file with two providers says nothing', () => {
    copy('prisma-7');
    file('db/migrations/migration_lock.toml', 'x = """\nprovider = "mysql"\n"""\nprovider = "postgresql"\n');
    expect(() => check(root)).toThrow('does not say for which database');
  });

  it('ops.json with something unknown is not checked in full', () => {
    const op = { target: { id: 'postgres' }, precheck: [], execute: [{ sql: 'SELECT 1' }], postcheck: [] };
    expect(sqlOfOps(JSON.stringify([op])).problems).toEqual([]);
    expect(sqlOfOps(JSON.stringify([{ ...op, cleanup: [{ sql: 'DROP TABLE users' }] }])).problems).toHaveLength(1);
    expect(sqlOfOps(JSON.stringify([{ ...op, execute: [{ sql: 'SELECT 1', then: 'DROP TABLE users' }] }])).problems).toHaveLength(1);
  });
});


describe('no migration file disappears', () => {
  const D = 'DROP TABLE users;';
  /** Everything that can lie in one directory. Every .sql and ops.json file in it drops a table. */
  const LAYOUTS: Record<string, () => void> = {
    lock: () => file('m/migration_lock.toml', 'provider = "postgresql"\n'),
    prisma: () => file('m/20260101000000_a/migration.sql', D),
    journal: () => {
      file('m/0000_b.sql', D);
      file('m/meta/_journal.json', JSON.stringify({ dialect: 'postgresql', entries: [{ idx: 0, when: 1, tag: '0000_b' }] }));
    },
    drizzle1: () => {
      file('m/20260102000000_c/migration.sql', D);
      file('m/20260102000000_c/snapshot.json', '{"dialect": "postgresql"}');
    },
    prisma8: () => {
      file('m/20260103T0000_d/ops.json', JSON.stringify([{ id: 'x', target: { id: 'postgres' }, execute: [{ sql: D }] }]));
      file('m/20260103T0000_d/migration.json', '{}');
    },
    both: () => {
      file('m/20260104000000_e/migration.sql', D);
      file('m/20260104000000_e/ops.json', '[]');
      file('m/20260104000000_e/migration.json', '{}');
    },
    stray: () => file('m/by_hand.sql', D),
    nested: () => file('m/20260101000000_a/extra/down.sql', D),
    skipped: () => file('m/dist/migration.sql', D),
    hidden: () => file('m/.old/x.sql', D),
  };
  const names = Object.keys(LAYOUTS);

  it('in any combination of tools and stray files', () => {
    for (let bits = 1; bits < 1 << names.length; bits++) {
      const chosen = names.filter((_, i) => bits & (1 << i));
      if (!chosen.some((n) => ['prisma', 'journal', 'drizzle1', 'prisma8', 'both'].includes(n))) continue;
      rmSync(join(root, 'm'), { recursive: true, force: true });
      for (const name of chosen) LAYOUTS[name]!();
      const { sets, skipped } = chooseSets(findMigrations(root), 'postgres', (...args: string[]) => {
        // The CLI has a second, optional parameter.
        expect(args).toHaveLength(1);
        return relative(root, args[0]!);
      });
      const checked = new Set(sets.flatMap((s) => s.files.filter((f) => f.problem === undefined).map((f) => relative(root, f.path))));
      const all = readdirSync(join(root, 'm'), { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('.sql') || p.endsWith('ops.json')).map((p) => join('m', p));
      const lost = all.filter((p) => !checked.has(p) && !skipped.some((note) => note.includes(p) || note.startsWith(`${dirname(p)} `)));
      expect(lost, chosen.join(' + ')).toEqual([]);
      // Nothing that a tool runs is left with a note only.
      for (const [layout, path] of [['prisma', 'm/20260101000000_a/migration.sql'], ['journal', 'm/0000_b.sql'], ['drizzle1', 'm/20260102000000_c/migration.sql'], ['prisma8', 'm/20260103T0000_d/ops.json'], ['both', 'm/20260104000000_e/migration.sql'], ['both', 'm/20260104000000_e/ops.json']] as const) {
        if (chosen.includes(layout)) expect([...checked], chosen.join(' + ')).toContain(path);
      }
      // A folder that holds nothing but the nested file has really lost its migration.
      if (!chosen.includes('nested')) expect(sets.flatMap((s) => s.files).filter((f) => f.broken), chosen.join(' + ')).toEqual([]);
    }
  });
});
