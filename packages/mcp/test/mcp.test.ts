import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineHost } from '../src/engine-host.js';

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
      expect(result.structuredContent.safe).toBe(false);
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
      for (const d of result.structuredContent.diagnostics) expect(d.safeRewriteGuide.steps.length).toBeGreaterThan(0);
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
      'dir.sql',
      '.',
    ]) {
      const r = await client.call('lint_migration_file', { path, dialect: 'mysql' });
      expect(r.isError, path).toBe(true);
      answers.add(r.content[0].text);
    }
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

describe('EngineHost', () => {
  const worker = (code: string): URL => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
  const request = { sql: 'SELECT 1', options: { dialect: 'mysql' as const } };

  it('gives up on a job that hangs and serves the next one with a new worker', async () => {
    const host = new EngineHost(
      worker(`import { parentPort as p } from 'node:worker_threads';
        p.on('message', (m) => { if (m.sql === 'hang') for (;;); p.postMessage({ id: m.id, result: { ok: true } }); });
        p.postMessage({ ready: true });`),
      300,
    );
    const hung = expect(host.lint({ ...request, sql: 'hang' })).rejects.toThrow('not checked');
    const next = host.lint(request);
    await hung;
    expect(await next).toEqual({ ok: true });
    await host.close();
  });

  it('survives a worker that dies', async () => {
    const host = new EngineHost(
      worker(`import { parentPort as p } from 'node:worker_threads';
        p.on('message', (m) => { if (m.sql === 'die') process.exit(1); p.postMessage({ id: m.id, result: { ok: true } }); });
        p.postMessage({ ready: true });`),
    );
    await expect(host.lint({ ...request, sql: 'die' })).rejects.toThrow('not checked');
    expect(await host.lint(request)).toEqual({ ok: true });
    await host.close();
  });
});
