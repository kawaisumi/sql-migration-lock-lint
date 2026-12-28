import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineHost } from '../../core/src/node/host.js';

const MAIN = fileURLToPath(new URL('../dist/main.js', import.meta.url));

interface Reply {
  id: number;
  result: any;
  error?: { code: number; message: string };
}

/** Speaks raw JSON-RPC, so the test does not depend on the SDK client. */
class Client {
  readonly raw: string[] = [];
  readonly process: ChildProcessWithoutNullStreams;
  private readonly waiting = new Map<number, (r: Reply) => void>();
  private id = 0;

  constructor(cwd: string) {
    this.process = spawn(process.execPath, [MAIN], { cwd, env: { ...process.env, MY_TOKEN: 'env-hunter2' } });
    this.process.stderr.on('data', (d: Buffer) => this.raw.push(d.toString()));
    createInterface({ input: this.process.stdout }).on('line', (line) => {
      this.raw.push(line);
      const reply = JSON.parse(line) as Reply;
      this.waiting.get(reply.id)?.(reply);
    });
  }
  request(method: string, params: object): Promise<Reply> {
    const id = ++this.id;
    this.process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve) => this.waiting.set(id, resolve));
  }
  notify(method: string): void {
    this.process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }
  async call(name: string, args: object): Promise<any> {
    return (await this.request('tools/call', { name, arguments: args })).result;
  }
}

let client: Client;
let root: string;
let outside: string;

beforeAll(async () => {
  outside = mkdtempSync(join(tmpdir(), 'lock-lint-outside-'));
  writeFileSync(join(outside, 'secret.sql'), 'DELETE FROM outside_table;');
  root = mkdtempSync(join(tmpdir(), 'lock-lint-mcp-'));
  mkdirSync(join(root, 'migrations'));
  mkdirSync(join(root, 'dir.sql'));
  writeFileSync(join(root, 'migrations', '1.sql'), "SELECT 1;\nCREATE INDEX i ON t (a) WHERE x = 'hunter2';\n");
  writeFileSync(join(root, '.env'), 'TOKEN=hunter2');
  symlinkSync(join(outside, 'secret.sql'), join(root, 'link.sql'));
  symlinkSync(join(root, '.env'), join(root, 'env.sql'));
  symlinkSync(outside, join(root, 'linkdir'));
  mkdirSync(join(root, 'history', 'V2'), { recursive: true });
  writeFileSync(join(root, 'history', 'V1.sql'), 'CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(20)) DEFAULT CHARSET=utf8mb4;');
  writeFileSync(join(root, 'history', 'V10.sql'), 'ALTER TABLE users MODIFY name VARCHAR(40), ALGORITHM=INPLACE, LOCK=NONE;');
  writeFileSync(join(root, 'history', 'V2', 'up.sql'), 'ALTER TABLE users MODIFY name VARCHAR(100), ALGORITHM=INPLACE, LOCK=NONE;');

  client = new Client(root);
  const init = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  expect(init.result.serverInfo.name).toBe('sql-migration-lock-lint');
  client.notify('notifications/initialized');
});
afterAll(() => void client.process.kill());

describe('MCP server over stdio', () => {
  it('lists exactly the three tools', async () => {
    const { result } = await client.request('tools/list', {});
    expect(result.tools.map((t: { name: string }) => t.name).sort()).toEqual(['explain_rule', 'lint_migration_file', 'lint_sql']);
    for (const t of result.tools) expect(t.annotations.readOnlyHint).toBe(true);
  });

  it('lint_sql answers within 100 ms and matches its output schema', async () => {
    const { result: list } = await client.request('tools/list', {});
    const schema = list.tools.find((t: { name: string }) => t.name === 'lint_sql').outputSchema;
    const { $schema: _, ...body } = schema;
    const validate = new Ajv({ strict: false }).compile(body);
    for (const args of [
      { sql: 'ALTER TABLE users ADD COLUMN a INT AFTER b;', dialect: 'mysql', version: '8.0.28' },
      { sql: 'CREATE INDEX i ON users (email); ALTER TABLE users ALTER email SET NOT NULL;', dialect: 'postgres', version: '15' },
      { sql: "SELECT * FROM t WHERE DATE(a) = '2026-01-01' LIMIT 5", dialect: 'mysql', mode: 'query' },
    ]) {
      const start = performance.now();
      const result = await client.call('lint_sql', args);
      expect(performance.now() - start).toBeLessThan(100);
      expect(validate(result.structuredContent), JSON.stringify(validate.errors)).toBe(true);
      expect(result.structuredContent.safe).toBe(result.structuredContent.verdict === 'safe');
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
      expect(result.structuredContent.diagnostics[0].safeRewriteGuide.steps.length).toBeGreaterThan(0);
    }
  });

  it('gives a version-dependent answer', async () => {
    const sql = 'ALTER TABLE users ADD COLUMN a INT AFTER b, ALGORITHM=INSTANT;';
    const old = await client.call('lint_sql', { sql, dialect: 'mysql', version: '8.0.28' });
    const recent = await client.call('lint_sql', { sql, dialect: 'mysql', version: '8.0.30' });
    expect([old.structuredContent.safe, recent.structuredContent.safe]).toEqual([false, true]);
  });

  it('never calls broken SQL safe', async () => {
    const r = await client.call('lint_sql', { sql: 'ALTER TABLE users FOO', dialect: 'mysql' });
    expect(r.structuredContent.safe).toBe(false);
    expect(r.structuredContent.diagnostics[0].ruleId).toBe('PARSE_ERROR');
  });

  it('lint_migration_file reads a file in the project', async () => {
    const r = await client.call('lint_migration_file', { path: 'migrations/1.sql', dialect: 'postgres' });
    expect(r.structuredContent).toMatchObject({ file: 'migrations/1.sql', statements: 2 });
    expect(r.structuredContent.diagnostics[0]).toMatchObject({ ruleId: 'pg/require-concurrent-index', line: 2 });
  });

  it('explain_rule returns versions and a safe template', async () => {
    const r = await client.call('explain_rule', { ruleId: 'mysql/drop-column-rebuild', dialect: 'mysql' });
    expect(r.content[0].text).toContain('8.0.29');
    const wrong = await client.call('explain_rule', { ruleId: 'mysql/drop-column-rebuild', dialect: 'postgres' });
    expect(wrong.isError).toBe(true);
  });

  it('reads nothing outside the project and nothing but .sql files', async () => {
    const answers = new Set<string>();
    for (const path of [
      join(outside, 'secret.sql'),
      join(outside, 'does-not-exist.sql'),
      '../'.repeat(20) + 'etc/passwd',
      '.env',
      'link.sql',
      'env.sql',
      'linkdir/secret.sql',
      'migrations/1.sql\0.txt',
    ]) {
      const r = await client.call('lint_migration_file', { path, dialect: 'mysql' });
      expect(r.isError, path).toBe(true);
      answers.add(r.content[0].text);
    }
    expect((await client.call('lint_migration_file', { path: 'linkdir', dialect: 'mysql' })).isError).toBe(true);
    // One answer for all of them, so the tool does not reveal which files exist.
    expect(answers.size).toBe(1);
  });

  it('answers bad arguments and input that is too large with an error, and keeps running', async () => {
    for (const args of [{}, { sql: 'SELECT 1', dialect: 'oracle' }, { sql: 'x'.repeat(1_000_001), dialect: 'mysql' }]) {
      const r = await client.request('tools/call', { name: 'lint_sql', arguments: args });
      expect(Boolean(r.error ?? r.result.isError)).toBe(true);
    }
    const bad = await client.call('lint_sql', { sql: 'SELECT 1', dialect: 'mysql', version: '5.7' });
    expect(bad.isError).toBe(true);
    const ok = await client.call('lint_sql', { sql: 'SELECT 1', dialect: 'mysql' });
    expect(ok.structuredContent.safe).toBe(true);
  });

  it('nothing it ever wrote contains a secret from the SQL, the project or the environment', async () => {
    await client.call('lint_sql', { sql: "UPDATE t SET p = 'hunter2'; ALTER USER x IDENTIFIED BY 'hunter2' y;", dialect: 'mysql' });
    expect(client.raw.join('\n')).not.toMatch(/hunter2|outside_table/);
  });
});

describe('agent-friendly output', () => {
  const long = Array.from({ length: 20 }, (_, i) => `ALTER TABLE t${i} ADD COLUMN a INT AFTER b;`).join('\n');

  it('repeats no explanation in compact mode, and everything in full mode', async () => {
    const args = { sql: long, dialect: 'mysql', version: '8.0.28' };
    const compact = (await client.call('lint_sql', args)).structuredContent;
    const full = (await client.call('lint_sql', { ...args, detail: 'full' })).structuredContent;
    expect(compact.diagnostics).toHaveLength(20);
    expect(compact.diagnostics[0].reason).toBeDefined();
    expect(compact.diagnostics[1].reason).toBeUndefined();
    expect(compact.diagnostics[1].safeRewriteGuide.sql).toBe('ALTER TABLE t1 ADD COLUMN a INT, ALGORITHM=INSTANT;');
    expect(full.diagnostics[1].reason).toBeDefined();
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length * 0.6);
  });

  it('accepts the other names of PostgreSQL', async () => {
    for (const dialect of ['postgres', 'postgresql', 'pg']) {
      const r = await client.call('lint_sql', { sql: 'SELECT 1', dialect });
      expect(r.structuredContent).toMatchObject({ dialect: 'postgres', verdict: 'safe', safe: true });
    }
  });

  it('does not call an unchecked statement safe', async () => {
    const r = await client.call('lint_sql', { sql: 'LOCK TABLES t WRITE;', dialect: 'mysql' });
    expect(r.structuredContent).toMatchObject({ verdict: 'unchecked', safe: false });
  });

  it('tells what the SQL accepts, and what depends on the transaction', async () => {
    const lint = async (sql: string, more = {}) => (await client.call('lint_sql', { sql, dialect: 'postgres', ...more })).structuredContent;
    const ignored = await lint('-- lock-lint-ignore sql/data-loss, pg/missing-lock-timeout: agreed\nDROP TABLE ${s}.t;', { placeholders: { s: 'app' } });
    expect(ignored).toMatchObject({ verdict: 'acknowledged', safe: false, ignored: [{ line: 2 }, { line: 2 }] });
    const fk = "SET lock_timeout = '5s'; ALTER TABLE o ADD CONSTRAINT c CHECK (a > 0) NOT VALID; ALTER TABLE o VALIDATE CONSTRAINT c;";
    expect((await lint(fk, { singleTransaction: true })).verdict).toBe('unsafe');
    expect((await lint(fk, { singleTransaction: false })).verdict).toBe('safe');
  });

  it('keeps the worst findings when there are too many', async () => {
    const r = await client.call('lint_sql', { sql: `${long}\n${long}\n${long}\nDELETE FROM t;`, dialect: 'mysql', version: '8.0.28' });
    expect(r.structuredContent.totalDiagnostics).toBe(61);
    expect(r.structuredContent.diagnostics).toHaveLength(50);
    expect(r.structuredContent.diagnostics.at(-1).ruleId).toBe('sql/dml-without-where');
  });

  it('checks a directory in natural order with a shared history', async () => {
    const r = (await client.call('lint_migration_file', { path: 'history', dialect: 'mysql', version: '8.0.36' })).structuredContent;
    // V1, V2/up, V10: VARCHAR(100) to VARCHAR(40) in the last file shrinks the column.
    expect(r.filesChecked).toBe(3);
    expect(r.diagnostics.map((d: any) => `${d.file} ${d.ruleId}`)).toEqual([
      'history/V2/up.sql mysql/unsafe-column-type-change',
      'history/V10.sql mysql/unsafe-column-type-change',
    ]);
  });

  it('reads earlier files for one new file without reporting them', async () => {
    const args = { path: 'history/V2/up.sql', dialect: 'mysql', version: '8.0.36' };
    expect((await client.call('lint_migration_file', args)).structuredContent.diagnostics).toEqual([]);
    const r = (await client.call('lint_migration_file', { ...args, historyDir: 'history' })).structuredContent;
    expect(r).toMatchObject({ file: 'history/V2/up.sql', totalDiagnostics: 1 });
    expect((await client.call('lint_migration_file', { ...args, historyDir: 'migrations' })).isError).toBe(true);
  });

  it('reports links in a directory that it did not follow', async () => {
    const r = (await client.call('lint_migration_file', { path: '.', dialect: 'postgres' })).structuredContent;
    expect(r.diagnostics.filter((d: any) => d.message === 'This file was not checked.').map((d: any) => d.file)).toEqual(['env.sql', 'link.sql', 'linkdir']);
    expect(client.raw.join('\n')).not.toContain('outside_table');
  });
});

describe('EngineHost', () => {
  const worker = (code: string): URL => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
  const request = { files: [{ name: 'a.sql', sql: 'SELECT 1' }], options: { dialect: 'mysql' as const } };
  const named = (sql: string) => ({ ...request, files: [{ name: 'a.sql', sql }] });

  it('gives up on a job that hangs and serves the next one with a new worker', async () => {
    const host = new EngineHost(
      worker(`import { parentPort as p } from 'node:worker_threads';
        p.on('message', (m) => { if (m.files[0].sql === 'hang') for (;;); p.postMessage({ id: m.id, results: [{ ok: true }] }); });
        p.postMessage({ ready: true });`),
      { fileMs: 300, memoryMb: 512 },
    );
    const hung = expect(host.lint(named('hang'))).rejects.toThrow('not checked');
    const next = host.lint(request);
    await hung;
    expect(await next).toEqual([{ ok: true }]);
    await host.close();
  });

  it('survives a worker that dies', async () => {
    const host = new EngineHost(
      worker(`import { parentPort as p } from 'node:worker_threads';
        p.on('message', (m) => { if (m.files[0].sql === 'die') process.exit(1); p.postMessage({ id: m.id, results: [{ ok: true }] }); });
        p.postMessage({ ready: true });`),
    );
    await expect(host.lint(named('die'))).rejects.toThrow('not checked');
    expect(await host.lint(request)).toEqual([{ ok: true }]);
    await host.close();
  });
});

describe('configuration and generated migrations', () => {
  const PROJECTS = fileURLToPath(new URL('../../core/test/projects', import.meta.url));
  let project: string;
  let c: Client;
  const text = (r: any): string => r.content[0].text;
  beforeAll(async () => {
    project = mkdtempSync(join(tmpdir(), 'lock-lint-mcp-orm-'));
    cpSync(join(PROJECTS, 'prisma-6-mysql'), project, { recursive: true });
    c = new Client(project);
    await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    c.notify('notifications/initialized');
  });
  afterAll(() => void c.process.kill());
  const config = (value: unknown): void => writeFileSync(join(project, '.locklintrc.json'), typeof value === 'string' ? value : JSON.stringify(value));

  it('finds the migrations and their database without any argument', async () => {
    const { structuredContent: all } = await c.call('lint_migration_file', {});
    expect(all).toMatchObject({ verdict: 'unsafe', dialect: 'mysql', filesChecked: 2, migrations: [{ tool: 'Prisma', directory: 'prisma/migrations' }] });
    expect(all.config).toBeUndefined();
    const { structuredContent: last } = await c.call('lint_migration_file', { last: 1 });
    expect(last.filesChecked).toBe(1);
    expect(last.diagnostics[0].file).toBe('prisma/migrations/20261228000000_change/migration.sql');
    expect((await c.call('lint_sql', { sql: 'SELECT 1;' })).structuredContent.dialect).toBe('mysql');
    expect(text(await c.call('lint_migration_file', { dialect: 'postgres' }))).toContain('is for mysql, not for postgres');
  });

  it('a path inside the generated migrations gets the older ones as context', async () => {
    for (const path of ['prisma/migrations/20261228000000_change/migration.sql', 'prisma/migrations/20261228000000_change']) {
      const { structuredContent: r } = await c.call('lint_migration_file', { path, version: '8.0.36' });
      expect(r.filesChecked, path).toBe(1);
      // Known from the first migration only.
      expect(r.diagnostics.some((d: any) => d.message.includes('Changing the definition of "Post"."title" to VARCHAR(100) copies')), path).toBe(true);
    }
  });

  it('reads .locklintrc.json, and an argument wins over it', async () => {
    const sql = 'ALTER TABLE users ADD COLUMN a INT AFTER b, ALGORITHM=INSTANT;';
    config({ dialect: 'mysql', version: '8.0.28', rules: { 'sql/limit-without-order-by': 'off', 'sql/data-loss': ['off', {}] }, placeholders: { t: 'users' } });
    const { structuredContent: r } = await c.call('lint_sql', { sql });
    expect(r).toMatchObject({ version: '8.0.28', verdict: 'unsafe', config: { file: '.locklintrc.json', rulesOff: ['sql/limit-without-order-by', 'sql/data-loss'] } });
    expect((await c.call('lint_sql', { sql, version: '8.0.36' })).structuredContent.verdict).toBe('safe');
    expect((await c.call('lint_sql', { sql: 'SELECT 1 FROM ${t} LIMIT 5;' })).structuredContent.verdict).toBe('safe');
    expect((await c.call('lint_migration_file', { last: 1 })).structuredContent.version).toBe('8.0.28');
    // The version belongs to MySQL.
    expect((await c.call('lint_sql', { sql: 'SELECT 1;', dialect: 'postgres' })).structuredContent.version).toMatch(/^14/);
  });

  it('lint_sql and lint_migration_file agree about the same SQL', async () => {
    const orm = mkdtempSync(join(tmpdir(), 'lock-lint-mcp-same-'));
    cpSync(join(PROJECTS, 'prisma-6-postgresql'), orm, { recursive: true });
    const own = new Client(orm);
    await own.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    own.notify('notifications/initialized');
    const verdicts = async (sql: string): Promise<string[]> => {
      const path = 'prisma/migrations/20261229000000_same/migration.sql';
      mkdirSync(join(orm, path, '..'), { recursive: true });
      writeFileSync(join(orm, path), sql);
      writeFileSync(join(orm, 'draft.sql'), sql);
      const calls = [own.call('lint_sql', { sql }), own.call('lint_migration_file', { path }), own.call('lint_migration_file', { last: 1 }), own.call('lint_migration_file', { path: 'draft.sql' })];
      return (await Promise.all(calls)).map((r) => r.structuredContent.verdict);
    };
    try {
      const index = "SET lock_timeout = '5s';\nCREATE INDEX CONCURRENTLY b ON t (a);";
      expect(await verdicts(index)).toEqual(Array(4).fill('unsafe'));
      expect(await verdicts("SET lock_timeout = '5s'; ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c;")).toEqual(Array(4).fill('unsafe'));
      expect(await verdicts('CREATE INDEX CONCURRENTLY b ON t (a);')).toEqual(Array(4).fill('safe'));
      expect((await own.call('lint_sql', { sql: index })).structuredContent.runBy).toEqual(['Prisma']);
      const byHand = (await own.call('lint_sql', { sql: index, singleTransaction: false })).structuredContent;
      expect(byHand.verdict).toBe('safe');
      expect(byHand.runBy).toBeUndefined();
      const added = 'ALTER TABLE t ADD COLUMN x int;';
      expect(await verdicts(added)).toEqual(Array(4).fill('safe'));
      writeFileSync(join(orm, '.locklintrc.json'), '{ "rules": { "pg/missing-lock-timeout": ["error", { "maxTimeout": "2s" }] } }');
      expect(await verdicts(added)).toEqual(Array(4).fill('unsafe'));
      expect(await verdicts(`SET lock_timeout = '3s'; ${added}`)).toEqual(Array(4).fill('unsafe'));
      expect(await verdicts(`SET lock_timeout = '2s'; ${added}`)).toEqual(Array(4).fill('safe'));
      // A search that failed is not one that found nothing.
      mkdirSync(join(orm, 'other/meta'), { recursive: true });
      writeFileSync(join(orm, 'other/meta/_journal.json'), '{');
      const failed = (await own.call('lint_sql', { sql: index, dialect: 'postgres' })).structuredContent;
      expect(failed).toMatchObject({ verdict: 'unsafe', runBy: ['Prisma', 'Drizzle'], skipped: [expect.stringContaining('failed')] });
    } finally {
      own.process.kill();
      rmSync(orm, { recursive: true });
    }
  });

  it('CLI and MCP agree about singleTransaction', async () => {
    config({ dialect: 'postgres', version: '16', singleTransaction: true });
    const sql = "SET lock_timeout = '5s'; ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c;";
    expect((await c.call('lint_sql', { sql })).structuredContent.verdict).toBe('unsafe');
    expect((await c.call('lint_sql', { sql, singleTransaction: false })).structuredContent.verdict).toBe('safe');
  });

  it('a broken configuration is an error and is not quoted', async () => {
    for (const broken of ['TOKEN=hunter2', { rulez: 'hunter2' }, { dialect: 'hunter2' }, { rules: { 'sql/data-loss': 'hunter2' } }, { rules: { hunter2: 'off' } }, { version: 5 }]) {
      config(broken);
      for (const [tool, args] of [['lint_sql', { sql: 'SELECT 1;' }], ['lint_migration_file', {}]] as const) {
        const r = await c.call(tool, args);
        expect(r.isError, JSON.stringify(broken)).toBe(true);
        expect(text(r)).toContain('.locklintrc.json');
      }
    }
    rmSync(join(project, '.locklintrc.json'));
    symlinkSync('/etc/passwd', join(project, '.locklintrc.json'));
    expect((await c.call('lint_sql', { sql: 'SELECT 1;' })).isError).toBe(true);
    rmSync(join(project, '.locklintrc.json'));
  });

  it('ops.json outside of a Prisma 8 project, or outside of the root, cannot be read', async () => {
    writeFileSync(join(project, 'ops.json'), '["hunter2"]');
    for (const path of ['ops.json', '../ops.json', 'prisma/schema.prisma']) {
      const r = await c.call('lint_migration_file', { path, dialect: 'mysql' });
      expect(r.isError, path).toBe(true);
      expect(text(r)).toBe('Only .sql files and directories inside the project can be read.');
    }
    expect(c.raw.join('')).not.toContain('hunter2');
  });
});

