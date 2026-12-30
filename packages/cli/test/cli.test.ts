import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AjvDraft04 from 'ajv-draft-04';
import addFormats from 'ajv-formats';
import { beforeEach, describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../dist/main.js', import.meta.url));
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'lock-lint-'));
  mkdirSync(join(cwd, '.git'));
});

function run(args: string[], input?: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd, input: input ?? '', encoding: 'utf8', maxBuffer: 1e8 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const file = (name: string, content: string): void => {
  mkdirSync(join(cwd, name, '..'), { recursive: true });
  writeFileSync(join(cwd, name), content);
};

const ERROR = 'CREATE INDEX i ON t (a);\n';
const WARNING = 'DROP TABLE t;\n';

describe('exit codes', () => {
  it('1 for an error', () => {
    file('m/1.sql', ERROR);
    expect(run(['lint', 'm', '-d', 'postgres']).status).toBe(1);
  });
  it('0 for warnings with --fail-on error, 1 with --fail-on warning', () => {
    file('m/1.sql', WARNING);
    expect(run(['lint', 'm', '-d', 'postgres', '--fail-on', 'error']).status).toBe(0);
    expect(run(['lint', 'm', '-d', 'postgres', '--fail-on', 'warning']).status).toBe(1);
  });
  it('1 for SQL that cannot be parsed', () => {
    expect(run(['lint', '-d', 'mysql'], 'ALTER TABLE t FOO;').status).toBe(1);
  });
  it('2 when nothing was checked', () => {
    file('empty/readme.md', '');
    file('utf16.sql', '\ufffe');
    writeFileSync(join(cwd, 'utf16.sql'), Buffer.from('\ufeffDELETE FROM t;', 'utf16le'));
    for (const args of [
      ['lint', 'missing', '-d', 'mysql'],
      ['lint', 'empty', '-d', 'mysql'],
      ['lint', 'utf16.sql', '-d', 'mysql'],
      ['lint', '-d', 'oracle'],
      ['lint'],
      ['lint', '-d', 'mysql', '--version', '5.7'],
      ['lint', '-d', 'mysql', '--format', 'xml'],
      ['lint', '-d', 'mysql', '--unknown'],
      ['explain', 'nope'],
    ]) {
      expect(run(args, 'SELECT 1;').status, args.join(' ')).toBe(2);
    }
  });
});

describe('input', () => {
  it('reads stdin', () => {
    const r = run(['lint', '--dialect', 'postgres', '--format', 'json'], 'CREATE INDEX idx_email ON users(email);');
    const out = JSON.parse(r.stdout);
    expect(out.summary).toEqual({ verdict: 'unsafe', files: 1, error: 1, warning: 0, info: 0 });
    expect(out.results[0].diagnostics[0].safeRewriteGuide.sql).toBe('CREATE INDEX CONCURRENTLY idx_email ON users(email);');
  });
  it('reads a Prisma-style tree in order and shares what earlier files establish', () => {
    file('prisma/migrations/2_validate/migration.sql', 'ALTER TABLE t VALIDATE CONSTRAINT c;');
    file('prisma/migrations/10_set/migration.sql', "SET lock_timeout = '1s'; ALTER TABLE t ALTER a SET NOT NULL;");
    file('prisma/migrations/1_add/migration.sql', "SET lock_timeout = '1s'; ALTER TABLE t ADD CONSTRAINT c CHECK (a IS NOT NULL) NOT VALID;");
    const r = run(['lint', 'prisma', '-d', 'postgres', '--format', 'json', '--fail-on', 'info']);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).results.map((x: { file: string }) => x.file)[2]).toBe('prisma/migrations/10_set/migration.sql');
  });
  it('does not follow symbolic links while walking a directory', () => {
    file('m/1.sql', 'SELECT 1;');
    symlinkSync(cwd, join(cwd, 'm', 'loop'));
    symlinkSync('/etc/passwd', join(cwd, 'm', 'passwd.sql'));
    symlinkSync(join(cwd, 'm', '1.sql'), join(cwd, 'm', 'same.sql'));
    const r = run(['lint', 'm', '-d', 'mysql', '-f', 'json']);
    const { results } = JSON.parse(r.stdout);
    // Left out without a word, they would look checked.
    expect(results.map((x: any) => [x.file, x.diagnostics[0]?.ruleId])).toEqual([
      ['m/1.sql', undefined],
      ['m/loop', 'PARSE_ERROR'],
      ['m/passwd.sql', 'PARSE_ERROR'],
    ]);
    expect(r.status).toBe(1);
  });
  it('--history reads earlier files without reporting them', () => {
    file('m/1.sql', 'CREATE TABLE t (id INT, a VARCHAR(20)) DEFAULT CHARSET=utf8mb4; DELETE FROM t;');
    file('m/2.down.sql', 'DROP TABLE t;');
    file('m/2.up.sql', 'ALTER TABLE t MODIFY a VARCHAR(100), ALGORITHM=INPLACE, LOCK=NONE;');
    const lint = (...args: string[]): string[] =>
      JSON.parse(run(['lint', 'm/2.up.sql', '-d', 'mysql', '-f', 'json', ...args]).stdout).results.flatMap((x: any) => x.diagnostics.map((d: any) => d.ruleId));
    expect(lint()).toEqual([]);
    expect(lint('--history', 'm')).toEqual(['mysql/unsafe-column-type-change']);
    expect(run(['lint', 'm/2.up.sql', '-d', 'mysql', '--history', 'nope']).status).toBe(2);
  });
  it('strips a byte order mark', () => {
    expect(run(['lint', '-d', 'mysql', '--fail-on', 'info'], '\ufeffSELECT 1;').status).toBe(0);
  });
});

describe('hostile files', () => {
  it('does not read a device or a pipe as configuration or as SQL', () => {
    symlinkSync('/dev/zero', join(cwd, '.locklintrc.json'));
    expect(run(['lint', '-d', 'mysql'], 'SELECT 1;').status).toBe(2);
    execFileSync('mkfifo', [join(cwd, 'pipe.json'), join(cwd, 'pipe.sql')]);
    expect(run(['lint', '-d', 'mysql', '--config', 'pipe.json'], 'SELECT 1;').status).toBe(2);
    file('ok.json', '{}');
    expect(run(['lint', 'pipe.sql', '-d', 'mysql', '--config', 'ok.json']).status).toBe(2);
  });
  it('keeps its exit code when the reader goes away', () => {
    file('many.sql', 'DELETE FROM t;\n'.repeat(3000));
    const r = spawnSync('bash', ['-c', `set -o pipefail; "${process.execPath}" "${MAIN}" lint many.sql -d mysql | head -1`], { cwd, encoding: 'utf8' });
    expect(r.status).toBe(1);
  });
  it('file and table names cannot start a workflow command or a link', () => {
    file('::stop-commands::x.sql', 'ALTER TABLE t ADD INDEX `a\n::error file=x::pwned` (b);\nDELETE FROM `[click](https://evil.example/)`;');
    const text = run(['lint', '::stop-commands::x.sql', '-d', 'mysql']).stdout;
    expect(text).not.toMatch(/^\s*::/m);
    const sarif = JSON.parse(run(['lint', '::stop-commands::x.sql', '-d', 'mysql', '-f', 'sarif']).stdout);
    expect(JSON.stringify(sarif.runs[0].results.map((r: any) => r.message.text))).not.toMatch(/[^\\]\[click[^\\]*\]\(/);
  });
});

describe('.locklintrc.json', () => {
  it('applies from a parent directory and switches off one rule', () => {
    file('.locklintrc.json', JSON.stringify({ dialect: 'postgres', version: '15', singleTransaction: false, rules: { 'pg/require-concurrent-index': 'off' } }));
    file('db/1.sql', `${ERROR}DELETE FROM t;\n`);
    const r = run(['lint', 'db', '--format', 'json']);
    expect(JSON.parse(r.stdout).results[0].diagnostics.map((d: { ruleId: string }) => d.ruleId)).toEqual(['sql/dml-without-where']);
  });
  it('is overridden by flags', () => {
    file('.locklintrc.json', JSON.stringify({ dialect: 'mysql', failOn: 'never' }));
    expect(run(['lint'], 'DELETE FROM t;').status).toBe(0);
    expect(run(['lint', '--fail-on', 'error'], 'DELETE FROM t;').status).toBe(1);
  });
  it.each([
    '{ not json hunter2',
    '[]',
    '{"rulez":{}}',
    '{"rules":{"pg/typo":"off"}}',
    '{"rules":{"PARSE_ERROR":"off"}}',
    '{"rules":{"sql/dml-without-where":"info"}}',
    '{"version":8}',
    '{"singleTransaction":"yes"}',
    '{"placeholders":{"a b":"hunter2"}}',
    '{"placeholders":["hunter2"]}',
  ])('rejects %s', (content) => {
    file('.locklintrc.json', content);
    const r = run(['lint', '-d', 'postgres'], 'SELECT 1;');
    expect(r.status).toBe(2);
    expect(r.stderr).not.toContain('hunter2');
  });
});

describe('output', () => {
  const sql = "ALTER TABLE t ALTER a SET NOT NULL;\nUPDATE t SET token = 'hunter2';\nALTER TABLE t FOO 'hunter2';\n";

  it('SARIF is valid against the official 2.1.0 schema', () => {
    file('db/mig ration#1.sql', sql);
    const r = run(['lint', 'db', '-d', 'postgres', '--format', 'sarif']);
    const report = JSON.parse(r.stdout);
    const schema = JSON.parse(readFileSync(new URL('./schema/sarif-2.1.0.json', import.meta.url), 'utf8'));
    const ajv = new AjvDraft04({ strict: false, allErrors: true });
    addFormats(ajv as never);
    const validate = ajv.compile(schema);
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    const { results, tool } = report.runs[0];
    // The hint about one transaction is the fifth.
    expect(results).toHaveLength(5);
    for (const x of results) expect(tool.driver.rules[x.ruleIndex].id).toBe(x.ruleId);
    expect(results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('db/mig%20ration%231.sql');
  });

  it('no format shows literals from the SQL', () => {
    for (const format of ['text', 'json', 'sarif']) {
      const r = run(['lint', '-d', 'postgres', '--format', format], sql);
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).not.toContain('hunter2');
    }
  });

  it('file names cannot inject terminal escapes', () => {
    file('m/a\u001b[31m.sql', 'DELETE FROM t;');
    expect(run(['lint', 'm', '-d', 'mysql']).stdout).not.toContain('\u001b');
  });

  it('prints an explanation once, however many findings share it', () => {
    const r = run(['lint', '-d', 'mysql', '--version', '8.0.36'], Array(20).fill('ALTER TABLE t ADD INDEX i (a);').join('\n'));
    expect(r.stdout.match(/ why {2}/g)).toHaveLength(1);
    expect(r.stdout.split('\n').length).toBeLessThan(90);
  });
  it('prints the required steps next to the SQL, and the verdict', () => {
    const out = run(['lint', '-d', 'mysql', '--version', '8.0.36'], 'ALTER TABLE o ADD FOREIGN KEY (a) REFERENCES u (id);').stdout;
    expect(out).toContain('SET SESSION foreign_key_checks = OFF;');
    expect(out).toMatch(/- .*SELECT COUNT\(\*\) FROM o/);
    expect(out).toContain('Verdict: unsafe');
    expect(out).not.toContain('statement in sql.');
  });
  it('names every line of a merged hint, in SARIF as results of their own', () => {
    const sql = Array.from({ length: 3 }, (_, i) => `ALTER TABLE t${i} ADD INDEX i (a);`).join('\n');
    expect(run(['lint', '-d', 'mysql', '--version', '8.0.36'], sql).stdout).toContain('also on lines 2, 3');
    const report = JSON.parse(run(['lint', '-d', 'mysql', '--version', '8.0.36', '-f', 'sarif'], sql).stdout);
    expect(report.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine)).toEqual([1, 2, 3]);
  });
  it('lists what comments hide', () => {
    const out = run(['lint', '-d', 'mysql'], '-- lock-lint-ignore sql/data-loss: agreed\nDROP TABLE t;').stdout;
    expect(out).toContain('1 finding hidden by comments: stdin.sql:2 sql/data-loss');
    expect(out).toContain('Verdict: acknowledged');
  });
  it('takes placeholders and the transaction setting from flags', () => {
    const fk = "SET lock_timeout = '5s'; ALTER TABLE ${s}.o ADD CONSTRAINT c CHECK (a > 0) NOT VALID; ALTER TABLE ${s}.o VALIDATE CONSTRAINT c;";
    const lint = (...flags: string[]) => run(['lint', '-d', 'postgres', ...flags], fk);
    expect(lint().stdout).toContain('The value of ${s} is not known');
    expect(lint('--placeholder', 's=app').status).toBe(0);
    expect(lint('--placeholder', 's=app', '--single-transaction').stdout).toContain('pg/long-lock-in-transaction');
    expect(lint('--placeholder', 'hunter2')).toMatchObject({ status: 2, stderr: expect.not.stringContaining('hunter2') });
  });
  it('explains a rule', () => {
    expect(run(['explain', 'mysql/add-column-position-lock']).stdout).toContain('8.0.29+');
  });
});

describe('check: Prisma and Drizzle without any path', () => {
  const PROJECTS = fileURLToPath(new URL('../../core/test/projects', import.meta.url));
  const copy = (project: string, to = '.'): void => cpSync(join(PROJECTS, project), join(cwd, to), { recursive: true });
  const files = (r: { stdout: string }): string[] => JSON.parse(r.stdout).results.map((x: { file: string }) => x.file);
  const JSON_OUT = ['--format', 'json'];

  it('is the command that runs when none is given', () => {
    copy('prisma-6-postgresql');
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe('Prisma for PostgreSQL in prisma/migrations: checking 2 migrations\n');
    expect(r.stdout).toContain('prisma/migrations/20261228000000_change/migration.sql:21:1');
    expect(run(['check', '.']).stdout).toBe(r.stdout);
    expect(run(['prisma']).stdout).toBe(r.stdout);
    expect(run(['--version', '16', '--last', '1', ...JSON_OUT]).stdout).toContain('"files": 1');
  });

  it('--last reads the older ones for the table definitions only', () => {
    copy('drizzle-mysql');
    expect(files(run(['--last', '1', ...JSON_OUT]))).toEqual(['drizzle/0002_dropbody.sql']);
    for (const bad of ['0', 'x', '-1', '1.5']) expect(run(['--last', bad]).status, bad).toBe(2);
  });

  it('--only takes the output of git, also from a directory below the repository', () => {
    copy('drizzle-postgresql', 'web');
    const list = 'web/drizzle/0002_dropbody.sql\nweb/drizzle/meta/_journal.json\n';
    const r = run(['--only', '-', ...JSON_OUT], list);
    expect(files(r)).toEqual(['web/drizzle/0002_dropbody.sql']);
    expect(r.stderr).toContain('checking 1 of 3 migrations');
    file('changed.txt', list.replaceAll('\n', '\0'));
    expect(files(run(['--only', 'changed.txt', ...JSON_OUT]))).toEqual(['web/drizzle/0002_dropbody.sql']);
    const below = spawnSync(process.execPath, [MAIN, '--only', '../changed.txt', ...JSON_OUT], { cwd: join(cwd, 'web'), encoding: 'utf8' });
    expect(files(below)).toEqual(['drizzle/0002_dropbody.sql']);
  });

  it('--only without a migration is fine, and says so', () => {
    copy('prisma-7');
    file('src/a.ts', '');
    file('sql/report.sql', '');
    const r = run(['--only', '-'], 'src/a.ts\nsql/report.sql\n');
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('names no migration');
    expect(r.stderr).toContain('is there: sql/report.sql');
    expect(run(['--only', '-', '--format', 'sarif'], '').status).toBe(0);
  });

  it('--only with a list that cannot be right is an error', () => {
    copy('prisma-7');
    expect(run(['--only', '-'], 'other/base/migration.sql\n').stderr).toContain('None of the files that --only lists exists');
    expect(run(['--only', '-'], '"db/migrations/\\303\\251/migration.sql"\n').stderr).toContain('git diff -z');
    expect(run(['--only', 'missing.txt']).status).toBe(2);
    expect(run(['--only', '-', '--last', '1'], '').status).toBe(2);
  });

  it('--only: 0 files are not "safe"', () => {
    copy('prisma-7');
    file('a.ts', '');
    const r = run(['--only', '-', ...JSON_OUT], 'a.ts\n');
    expect(JSON.parse(r.stdout)).toMatchObject({ summary: { verdict: null, files: 0 }, results: [] });
    expect(run(['--only', '-'], 'a.ts\n').stdout).toBe('Nothing to check.\n');
  });

  it('--only: a changed migration that was not found is a finding, except in another project or database', () => {
    copy('prisma-7', 'a');
    copy('prisma-7', 'a/build/x');
    copy('drizzle-postgresql', 'a/.hidden');
    copy('prisma-7', 'b');
    copy('drizzle-mysql', 'a/my');
    const list = (path: string): { status: number | null; stdout: string } => run(['check', 'a', '-d', 'postgres', '--only', '-'], `${path}\n`);
    for (const path of ['a/build/x/db/migrations/20261227151546_init/migration.sql', 'a/.hidden/drizzle/0001_change.sql']) {
      expect(list(path).status, path).toBe(1);
      expect(list(path).stdout, path).toContain('This file was not checked.');
    }
    for (const path of ['b/db/migrations/20261227151546_init/migration.sql', 'a/my/drizzle/0001_change.sql']) expect(list(path), path).toMatchObject({ status: 0, stdout: 'Nothing to check.\n' });
  });

  it('--only: a directory behind a link, and an old file with a new journal entry', () => {
    copy('drizzle-postgresql', 'real');
    symlinkSync('real', join(cwd, 'link'));
    expect(run(['check', 'link', '--only', '-'], 'real/drizzle/0002_dropbody.sql\n').stdout).toContain('sql/data-loss');
    file('real/drizzle/0000_old.sql', 'DROP TABLE users;');
    const journal = JSON.parse(readFileSync(join(cwd, 'real/drizzle/meta/_journal.json'), 'utf8'));
    journal.entries.splice(1, 0, { idx: 3, when: 1e14, tag: '0000_old' });
    file('real/drizzle/meta/_journal.json', JSON.stringify(journal));
    for (const list of ['real/drizzle/meta/_journal.json\n', 'real/drizzle/meta/_journal.json\nreal/drizzle/0002_dropbody.sql\n']) {
      expect(files(run(['check', 'real', '--only', '-', ...JSON_OUT], list)), list).toContain('real/drizzle/0000_old.sql');
    }
  });

  it('names what was not searched, and which rules are off', () => {
    copy('prisma-7', 'a');
    copy('prisma-7', '.real');
    symlinkSync('../.real/db', join(cwd, 'a/other'));
    file('.locklintrc.json', '{ "rules": { "sql/data-loss": ["off", {}] } }');
    const { stderr } = run([]);
    expect(stderr).toContain('a/other was not searched: symbolic links are not followed.');
    expect(stderr).toContain('Rules that the configuration switches off: sql/data-loss');
  });

  it('a name cannot give a command to GitHub Actions', () => {
    for (const format of ['text', 'json', 'sarif']) {
      const r = run(['lint', '-d', 'postgres', '--format', format], 'DROP TABLE "##[add-mask]e";');
      expect(r.stdout).toContain('add-mask');
      expect(r.stdout, format).not.toContain('##[');
      if (format === 'json') expect(JSON.stringify(JSON.parse(r.stdout))).toContain('##[add-mask]');
    }
  });

  it('uses the configuration, also one next to the project', () => {
    copy('prisma-6-mysql', 'api');
    file('api/.locklintrc.json', '{ "version": "8.0.36", "failOn": "never" }');
    const r = run(['check', 'api', ...JSON_OUT]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).results[0].version).toBe('8.0.36');
    expect(run(['check', 'api', '-d', 'postgres', '--version', '16']).stderr).toContain('is for mysql, not for postgres');
    expect(run(['check', 'api', '--version', '16']).status).toBe(2);
  });

  it('2 and a reason when nothing was checked', () => {
    file('a.sql', ERROR);
    expect(run([])).toMatchObject({ status: 2, stdout: '' });
    expect(run(['a.sql']).stderr).toContain('lock-lint lint <file>');
    expect(run(['rulez']).stderr).toContain('--help');
  });

  it('the lint command and stdin run SQL the way the project does', () => {
    const both = "SET lock_timeout = '5s';\nCREATE INDEX CONCURRENTLY b ON t (a);\n";
    const lint = (...args: string[]): { status: number | null; verdict: string; stderr: string } => {
      const r = run(['lint', '-d', 'postgres', ...JSON_OUT, ...args], both);
      return { status: r.status, verdict: JSON.parse(r.stdout).summary.verdict, stderr: r.stderr };
    };
    file('draft.sql', both);
    expect(lint('draft.sql')).toEqual({ status: 0, verdict: 'safe', stderr: '' });
    for (const project of ['prisma-6-postgresql', 'drizzle-1-postgresql']) {
      copy(project, 'app');
      for (const args of [['draft.sql'], []]) expect(lint(...args), project).toMatchObject({ status: 1, verdict: 'unsafe', stderr: expect.stringContaining('--no-single-transaction') });
      expect(lint('draft.sql', '--no-single-transaction')).toEqual({ status: 0, verdict: 'safe', stderr: '' });
      expect(lint('draft.sql', '--mode', 'query').stderr).toBe('');
      execFileSync('rm', ['-r', join(cwd, 'app')]);
    }
    // From another directory, and with a database that has no such transactions.
    copy('prisma-6-postgresql', 'app');
    const path = 'app/prisma/migrations/20261229000000_index/migration.sql';
    file(path, both);
    mkdirSync(join(cwd, 'elsewhere'));
    const other = spawnSync(process.execPath, [MAIN, 'lint', `../${path}`, '-d', 'postgres'], { cwd: join(cwd, 'elsewhere'), encoding: 'utf8' });
    expect(other.stdout).toContain('pg/require-concurrent-index');
    expect(run(['lint', '-d', 'mysql'], 'SELECT 1;').stderr).toBe('');
  });

  it('a failed search, or a tool for another database, does not make SQL safe', () => {
    const slow = "SET lock_timeout = '5s'; ALTER TABLE t ADD COLUMN x int; UPDATE t SET x = 1 WHERE a = 1;";
    const verdict = (...args: string[]): string => JSON.parse(run(['lint', '-d', 'postgres', ...JSON_OUT, ...args], slow).stdout).summary.verdict;
    file('broken/meta/_journal.json', '{');
    expect(verdict()).toBe('unsafe');
    expect(run(['lint', '-d', 'postgres'], slow).stderr).toContain('The search for Prisma and Drizzle failed');
    expect(verdict('--no-single-transaction')).toBe('safe');
    execFileSync('rm', ['-r', join(cwd, 'broken')]);

    copy('drizzle-postgresql', 'packages/db');
    copy('prisma-6-mysql', 'apps/a');
    const near = spawnSync(process.execPath, [MAIN, 'lint', '-d', 'postgres', '--fail-on', 'warning'], { cwd: join(cwd, 'apps/a'), input: slow, encoding: 'utf8' });
    expect(near.stderr).toContain('The project uses Drizzle');
    expect(near.status).toBe(1);
  });

  it('the configuration does not change how a tool runs its own migrations, the command line does', () => {
    copy('prisma-6-postgresql');
    const path = 'prisma/migrations/20261229000000_x/migration.sql';
    file(path, "SET lock_timeout = '5s';\nCREATE INDEX CONCURRENTLY b ON t (a);\n");
    file('.locklintrc.json', '{"dialect": "postgres", "singleTransaction": false}');
    for (const args of [['--last', '1'], ['lint', path]]) {
      expect(run(args).status, args[0]).toBe(1);
      expect(run([...args, '--no-single-transaction']).status, args[0]).toBe(0);
    }
    // For SQL that is not one of them, the configuration says how it is run.
    expect(run(['lint'], "SET lock_timeout = '5s';\nCREATE INDEX CONCURRENTLY b ON t (a);\n").status).toBe(0);
  });

  it('lock_timeout is a hint until the configuration switches it on', () => {
    copy('prisma-6-postgresql');
    file('prisma/migrations/20261229000000_x/migration.sql', 'ALTER TABLE t ADD COLUMN x int;');
    const last = (): { status: number | null; verdict: string } => {
      const r = run(['--last', '1', ...JSON_OUT]);
      expect(r.stdout).toContain('pg/missing-lock-timeout');
      return { status: r.status, verdict: JSON.parse(r.stdout).summary.verdict };
    };
    expect(last()).toEqual({ status: 0, verdict: 'safe' });
    // The line that README shows.
    const line = /^    ("pg\/missing-lock-timeout": .*)$/m.exec(readFileSync(new URL('../../../README.md', import.meta.url), 'utf8'))![1]!;
    file('.locklintrc.json', `{ "rules": { ${line.replace(/,$/, '')} } }`);
    expect(last()).toEqual({ status: 1, verdict: 'unsafe' });
    file('.locklintrc.json', '{ "rules": { "pg/missing-lock-timeout": ["error", { "maxTimeout": "soon" }] } }');
    expect(run([]).status).toBe(2);
  });

  it('files of other tools and stray files among the migrations are named, and the rest is checked', () => {
    copy('prisma-6-postgresql');
    const names = Array.from({ length: 12 }, (_, i) => `prisma/migrations/20261227151442_init/${String(i).padStart(2, '0')}.sql`);
    for (const name of names) file(name, 'DROP TABLE users;');
    file('prisma/migrations/seed.sql', 'SELECT 1;');
    file('changed.txt', `${names[0]}\nprisma/migrations/20261228000000_change/migration.sql\n`);
    for (const args of [[], ['--last', '1'], ['--only', 'changed.txt']]) {
      const r = run(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr).toContain(`among the migrations: ${names[0]}, `);
      expect(r.stderr).toContain(' and 3 more.');
      expect(r.stdout).toContain('Verdict: unsafe');
    }
    // A folder of Prisma 6 does not become one of Prisma 8 because of files that lie next to its SQL.
    file('prisma/migrations/20270101000000_x/migration.sql', 'DROP TABLE users;');
    file('prisma/migrations/20270101000000_x/ops.json', '[]');
    file('prisma/migrations/20270101000000_x/migration.json', '{}');
    expect(run([]).stdout).toContain('20270101000000_x/migration.sql:1:1');
  });

  it('a file that one tool runs is not judged by the rules of the other', () => {
    copy('prisma-6-postgresql', 'a');
    copy('drizzle-postgresql', 'b');
    const alone = 'CREATE INDEX CONCURRENTLY b ON t (a);\n';
    const path = 'a/prisma/migrations/20261229000000_index/migration.sql';
    file(path, alone);
    // Prisma runs a single statement without a transaction. Drizzle never does.
    expect(run(['lint', path, '-d', 'postgres']).stdout).not.toContain('pg/require-concurrent-index');
    expect(run(['lint', '-d', 'postgres'], alone).stdout).toContain('pg/require-concurrent-index');
  });

  it('--tool-version and --help still work', () => {
    expect(run(['--tool-version'])).toMatchObject({ status: 0, stdout: expect.stringMatching(/^\d+\.\d+\.\d+\n$/) });
    expect(run(['--help']).stdout).toContain('check');
  });

  it('--version alone shows the version of the tool, but is not a passed check', () => {
    const r = run(['--version']);
    expect(r.stdout).toBe(run(['--tool-version']).stdout);
    expect(r.stderr).toContain('no SQL was checked');
    expect(r.status).toBe(2);
    // With another argument it stays the version of the server, which must not be missing.
    expect(run(['lint', '--version'])).toMatchObject({ status: 2, stdout: '' });
    expect(run(['lint', '-d', 'mysql', '--version', '8.0.36'], 'SELECT 1')).toMatchObject({ status: 0 });
  });
});

it('the workflow in examples works in a pull request', () => {
  const yaml = readFileSync(new URL('../../../examples/github-actions.yml', import.meta.url), 'utf8');
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const npx = `npx --yes sql-migration-lock-lint@${version}`;
  expect(yaml).toContain(npx);
  expect(readFileSync(new URL('../../../README.md', import.meta.url), 'utf8')).toContain(yaml.split('\n').slice(2).join('\n'));
  const commands = [...yaml.matchAll(/- run: (.*)/g)].map((m) => m[1]!.replace(npx, `"${process.execPath}" "${MAIN}"`));
  const temp = mkdtempSync(join(tmpdir(), 'lock-lint-runner-'));
  const sh = (script: string): { status: number | null; stdout: string; stderr: string } =>
    spawnSync('bash', ['-e', '-c', script], { cwd, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: temp } });
  const git = 'git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false';
  const migration = 'db/prisma/migrations';
  file(`${migration}/migration_lock.toml`, 'provider = "mysql"\n');
  file(`${migration}/1_init/migration.sql`, 'CREATE TABLE t (id INT PRIMARY KEY, a INT); DROP TABLE old;');
  // The merge commit that GitHub checks out: first the target branch, then the pull request.
  const open = `rm -rf .git && git init -q -b main . && ${git} add -A && ${git} commit -qm base && git checkout -qb change`;
  const merge = `${git} add -A && ${git} commit -qm change && git checkout -q main && ${git} merge -q --no-ff -m merge change`;
  expect(sh(open).stderr).toBe('');
  file(`${migration}/2_größe/migration.sql`, 'ALTER TABLE t MODIFY a BIGINT;');
  expect(sh(merge).status).toBe(0);
  const bad = sh(commands.join('\n'));
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain('checking 1 of 2 migrations');
  expect(bad.stdout).toContain('1 error, 0 warnings (1 file');
  // Copied as it is, it has to work for the other database too.
  expect(yaml.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')).not.toMatch(/--version|--dialect/);
  file(`${migration}/migration_lock.toml`, 'provider = "postgresql"\n');
  const postgres = sh(commands.join('\n'));
  expect(postgres.status).toBe(1);
  expect(postgres.stderr).toContain('Prisma for PostgreSQL');
  expect(sh('git checkout -q .').status).toBe(0);
  file('README.md', 'x');
  expect(sh(`git checkout -qb docs && ${git} add -A && ${git} commit -qm docs && git checkout -q main && ${git} merge -q --no-ff -m merge docs`).status).toBe(0);
  expect(sh(commands.join('\n')).status).toBe(0);
});
