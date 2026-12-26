import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
const WARNING = 'ALTER TABLE t ADD COLUMN a int;\n';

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
    expect(out.summary).toEqual({ files: 1, error: 1, warning: 0, info: 0 });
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
    expect(JSON.parse(run(['lint', 'm', '-d', 'mysql', '-f', 'json']).stdout).summary.files).toBe(1);
  });
  it('strips a byte order mark', () => {
    expect(run(['lint', '-d', 'mysql', '--fail-on', 'info'], '\ufeffSELECT 1;').status).toBe(0);
  });
});

describe('.locklintrc.json', () => {
  it('applies from a parent directory and switches off one rule', () => {
    file('.locklintrc.json', JSON.stringify({ dialect: 'postgres', version: '15', rules: { 'pg/require-concurrent-index': 'off' } }));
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
    expect(results).toHaveLength(4);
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

  it('explains a rule', () => {
    expect(run(['explain', 'mysql/add-column-position-lock']).stdout).toContain('8.0.29+');
  });
});
