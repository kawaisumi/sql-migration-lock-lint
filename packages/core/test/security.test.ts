import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { initialize, lint, type Dialect } from '../src/index.js';
import { loadFixtures } from './helpers.js';

beforeAll(initialize);

const SECRET = 'hunter2-S3cret';

describe('literals never reach the output', () => {
  const cases: [Dialect, string][] = [
    ['mysql', `UPDATE users SET password = '${SECRET}'`],
    ['mysql', `DELETE FROM t WHERE '${SECRET}' = '${SECRET}'`],
    ['mysql', `ALTER TABLE t ADD COLUMN a VARCHAR(50) DEFAULT '${SECRET}' COMMENT "${SECRET}" AFTER b`],
    ['mysql', `ALTER TABLE t MODIFY a ENUM('${SECRET}', 'b')`],
    ['mysql', `ALTER TABLE t MODIFY a VARCHAR(50) DEFAULT '${SECRET}'`],
    ['mysql', `ALTER TABLE t ADD CHECK (a <> '${SECRET}')`],
    ['mysql', `ALTER USER 'app'@'%' IDENTIFIED BY '${SECRET}'`],
    ['mysql', `CREATE USER app IDENTIFIED BY '${SECRET}' garbage`],
    ['mysql', `SELECT * FROM t WHERE LOWER(a) = '${SECRET}' LIMIT 5`],
    ['mysql', `SELECT * FROM t WHERE a LIKE '%${SECRET}'`],
    ['mysql', `ALTER TABLE t ADD INDEX i (a) COMMENT '${SECRET}'`],
    ['mysql', `/* ${SECRET} */ ALTER TABLE t DROP a -- ${SECRET}`],
    ['mysql', `-- lock-lint-ignore ${SECRET}\nSELECT 1`],
    ['mysql', `SELECT '${SECRET}`],
    ['postgres', `CREATE INDEX i ON t (a) WHERE token = '${SECRET}'`],
    ['postgres', `CREATE INDEX i ON t (a) WHERE token = $x$${SECRET}$x$`],
    ['postgres', `CREATE INDEX i ON t (a) WHERE token = E'${SECRET}\\n'`],
    ['postgres', `ALTER ROLE app PASSWORD '${SECRET}' garbage`],
    ['postgres', `ALTER TABLE t ADD COLUMN a text DEFAULT '${SECRET}'`],
    ['postgres', `ALTER TABLE t ALTER a TYPE int USING coalesce(a, '${SECRET}')::int`],
    ['postgres', `DO $$ BEGIN EXECUTE 'ALTER ROLE x PASSWORD ''${SECRET}'''; UPDATE t SET a = '${SECRET}'; END $$`],
    ['postgres', `DO $$ BEGIN SELEC '${SECRET}'; END $$`],
    ['postgres', `CREATE USER MAPPING FOR x SERVER s OPTIONS (password '${SECRET}'`],
  ];
  it.each(cases)('%s: %s', (dialect, sql) => {
    const { diagnostics } = lint(sql, { dialect });
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(JSON.stringify(diagnostics)).not.toContain('hunter2');
  });

  it('also holds when the literals of every fixture are replaced', () => {
    for (const f of loadFixtures()) {
      const sql = f.sql.replace(/'[^'\n]*'/g, `'${SECRET}'`);
      expect(JSON.stringify(lint(sql, f.options)), f.name).not.toContain('hunter2');
    }
  });

  it('errors do not quote configuration or version input beyond the rule name', () => {
    expect(() => lint('SELECT 1', { dialect: 'mysql', version: SECRET })).toThrow(/^(?!.*hunter2)/);
  });
});

describe('identifiers cannot carry an attack', () => {
  it('drops control and bidi characters and caps the length', () => {
    const name = `a\u001b[31m\u202eb${'x'.repeat(500)}`;
    for (const [dialect, quote] of [['mysql', '`'], ['postgres', '"']] as const) {
      const out = JSON.stringify(lint(`DELETE FROM ${quote}${name}${quote}`, { dialect }).diagnostics);
      expect(out).not.toMatch(/\\u001b|\u202e/);
      expect(out).not.toContain('x'.repeat(100));
    }
  });
});

describe('hostile input ends quickly', () => {
  const big = 20_000;
  const cases: Record<string, string> = {
    parentheses: `SELECT ${'('.repeat(big)}1${')'.repeat(big)}`,
    'nested functions': `SELECT ${'f('.repeat(150)}1${')'.repeat(150)}`,
    'nested case': `SELECT ${'CASE WHEN a THEN '.repeat(100)}1${' END'.repeat(100)}`,
    'nested subqueries': `SELECT * FROM ${'(SELECT * FROM '.repeat(60)}t${') a'.repeat(60)}`,
    'and chain': `SELECT * FROM t WHERE ${Array(3000).fill("lower(a) = 'x'").join(' AND ')}`,
    'not chain': `SELECT ${'NOT '.repeat(big)}1`,
    'minus chain': `SELECT ${'- '.repeat(big)}1`,
    'comment openers': '/*'.repeat(big),
    quotes: "'".repeat(big + 1),
    dollars: '$a$ '.repeat(big) + '$b$',
    'null safe': 'SELECT 1 <=> '.repeat(500) + '1',
    semicolons: 'SELECT 1;'.repeat(5000),
    'alter actions': `ALTER TABLE t ${Array(5000).fill('ADD COLUMN a INT AFTER b').join(', ')}`,
    'required columns': `ALTER TABLE t ${Array(5000).fill('ADD COLUMN a DATE NOT NULL').join(', ')}`,
    'ignore comments': '-- lock-lint-ignore sql/dml-without-where: x\nDELETE FROM t;\n'.repeat(3000),
    'index hints': `SELECT * FROM t ${'USE INDEX (a) '.repeat(5000)}`,
  };
  it.each(Object.entries(cases).flatMap(([n, s]) => [['mysql', n, s], ['postgres', n, s]] as const))(
    '%s: %s',
    (dialect, _name, sql) => {
      const start = performance.now();
      lint(sql, { dialect });
      expect(performance.now() - start).toBeLessThan(5000);
    },
  );
  it('the PostgreSQL parser still works after it ran out of memory', () => {
    lint(`SELECT ${'- '.repeat(200_000)}1`, { dialect: 'postgres' });
    expect(lint('SELECT 1', { dialect: 'postgres' }).diagnostics).toEqual([]);
  });
});

describe('no network, no child processes', () => {
  it('the packages do not import anything that could send data out', () => {
    const packages = fileURLToPath(new URL('../../', import.meta.url));
    const files = ['core', 'cli', 'mcp', 'vscode'].flatMap((p) =>
      readdirSync(join(packages, p, 'src'), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name)),
    );
    expect(files.length).toBeGreaterThan(20);
    for (const f of files) {
      const source = readFileSync(f, 'utf8');
      expect(source, f).not.toMatch(/['"](node:)?(https?|http2|net|tls|dgram|dns|child_process|inspector)['"]/);
      expect(source, f).not.toMatch(/\bfetch\s*\(|WebSocket|\beval\s*\(|new Function\b/);
    }
  });
});
