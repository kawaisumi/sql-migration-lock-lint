import { beforeAll, describe, expect, it } from 'vitest';
import { initialize, lint, ruleCatalog, SchemaHistory, type Diagnostic, type LintOptions } from '../src/index.js';
import { loadFixtures } from './helpers.js';

beforeAll(initialize);

const ids = (sql: string, options: LintOptions): string[] => lint(sql, options).diagnostics.map((d) => d.ruleId);
const only = (sql: string, options: LintOptions, rule: string): Diagnostic => {
  const found = lint(sql, options).diagnostics.filter((d) => d.ruleId === rule);
  expect(found).toHaveLength(1);
  return found[0]!;
};

describe('version sensitivity', () => {
  const sql = 'ALTER TABLE users ADD COLUMN nickname VARCHAR(50) AFTER email;';
  const rule = 'mysql/add-column-position-lock';
  it.each([
    ['8.0.20', true],
    ['8.0.28', true],
    ['8.0.28-log', true],
    ['8.0.29', false],
    ['8.0.30', false],
    ['8.4', false],
    ['9.1.0', false],
    [undefined, true],
  ])('ADD COLUMN ... AFTER on %s', (version, reported) => {
    expect(ids(sql, { dialect: 'mysql', ...(version ? { version } : {}) }).includes(rule)).toBe(reported);
  });
  it('rejects versions it knows nothing about', () => {
    for (const version of ['5.7', 'latest', '8.0.28; DROP']) {
      expect(() => lint(sql, { dialect: 'mysql', version })).toThrow();
    }
    expect(() => lint('SELECT 1', { dialect: 'postgres', version: '13' })).toThrow();
  });
});

describe('lock impact', () => {
  const my28: LintOptions = { dialect: 'mysql', version: '8.0.28' };
  const pg: LintOptions = { dialect: 'postgres', version: '15' };
  it.each([
    ['ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4', my28, 'mysql/unsafe-column-type-change', 'SHARED', false, true, true],
    ['ALTER TABLE t MODIFY a BIGINT', my28, 'mysql/unsafe-column-type-change', 'SHARED', false, true, 'possible'],
    ['ALTER TABLE t ADD a INT AFTER b', my28, 'mysql/add-column-position-lock', 'ONLINE_REBUILD', false, false, true],
    ['ALTER TABLE t DROP a', my28, 'mysql/drop-column-rebuild', 'ONLINE_REBUILD', false, false, true],
    ['ALTER TABLE t ADD INDEX i (a)', my28, 'mysql/missing-lock-clause', 'METADATA_ONLY', false, false, false],
    ['ALTER TABLE t ADD CHECK (a > 0)', my28, 'mysql/missing-lock-clause', 'SHARED', false, true, true],
    ['CREATE INDEX i ON t (a)', pg, 'pg/require-concurrent-index', 'SHARE', false, true, false],
    ['DROP INDEX i', pg, 'pg/require-concurrent-index', 'ACCESS EXCLUSIVE', true, true, false],
    ['ALTER TABLE t ADD a int', pg, 'pg/missing-lock-timeout', 'ACCESS EXCLUSIVE', true, true, 'possible'],
    ['ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES u (id)', pg, 'pg/missing-lock-timeout', 'SHARE ROW EXCLUSIVE', false, true, 'possible'],
    ['ALTER TABLE t ALTER a SET NOT NULL', pg, 'pg/not-null-without-not-valid', 'ACCESS EXCLUSIVE', true, true, false],
    ['ALTER TABLE t ALTER a TYPE bigint', pg, 'pg/alter-column-type-rewrite', 'ACCESS EXCLUSIVE', true, true, true],
    ['ALTER TABLE t ALTER a TYPE text', pg, 'pg/alter-column-type-rewrite', 'ACCESS EXCLUSIVE', true, true, 'possible'],
    ['DELETE FROM t', pg, 'sql/dml-without-where', 'ROW_LOCKS', false, true, false],
    ["SELECT * FROM t WHERE lower(a) = 'x'", pg, 'sql/non-sargable-predicate', 'NONE', false, false, false],
  ] as const)('%s', (sql, options, rule, level, blocksReads, blocksWrites, tableRewrite) => {
    expect(only(sql, options, rule).lockImpact).toMatchObject({ level, blocksReads, blocksWrites, tableRewrite });
  });
});

describe('safeRewriteGuide', () => {
  // An agent that applies the guide must not end up in a loop.
  it('every suggested SQL is accepted by the linter', () => {
    let checked = 0;
    for (const f of loadFixtures()) {
      for (const d of lint(f.sql, f.options).diagnostics) {
        const sql = d.safeRewriteGuide.sql;
        expect(d.safeRewriteGuide.steps.length).toBeGreaterThan(0);
        if (sql === undefined || d.ruleId === 'INVALID_SUPPRESSION') continue;
        const fragment = !/^(ALTER|CREATE|DROP|SET|UPDATE|DELETE|DO|BEGIN|REINDEX|VACUUM|REFRESH)\b/.test(sql);
        const text = fragment ? `SELECT * FROM t ${sql.startsWith('WHERE') ? '' : 'WHERE '}${sql};` : sql;
        const again = lint(text, f.options).diagnostics.filter((x) => (x.ruleId === d.ruleId && !x.acknowledged) || x.ruleId === 'PARSE_ERROR');
        expect(again, `${f.name}:${d.line} ${d.ruleId}\n${text}`).toEqual([]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  it('does not offer a clause as the fix for a real type change', () => {
    const { diagnostics } = lint('ALTER TABLE t MODIFY a BIGINT;', { dialect: 'mysql', version: '8.0.36' });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.safeRewriteGuide.sql).toBeUndefined();
  });

  it('never combines INSTANT with a LOCK clause, which MySQL rejects', () => {
    for (const f of loadFixtures().filter((x) => x.options.dialect === 'mysql')) {
      for (const d of lint(f.sql, f.options).diagnostics) {
        expect(JSON.stringify(d.safeRewriteGuide)).not.toMatch(/INSTANT, LOCK/);
      }
    }
  });
});

describe('configuration', () => {
  const pg: LintOptions = { dialect: 'postgres', version: '15' };
  const sql = 'CREATE INDEX i ON t (a); DELETE FROM t;';
  it('switches off one rule only', () => {
    expect(ids(sql, { ...pg, singleTransaction: false, rules: { 'pg/require-concurrent-index': 'off' } })).toEqual(['sql/dml-without-where']);
  });
  it('changes the severity', () => {
    const d = lint(sql, { ...pg, rules: { 'pg/require-concurrent-index': 'info' } }).diagnostics[0]!;
    expect(d.severity).toBe('info');
  });
  it('passes options', () => {
    const q = 'SELECT * FROM t ORDER BY id LIMIT 5 OFFSET 500';
    expect(ids(q, pg)).toEqual([]);
    expect(ids(q, { ...pg, rules: { 'sql/limit-without-order-by': ['error', { maxOffset: 100 }] } })).toHaveLength(1);
  });
  it.each([
    [{ 'pg/no-such-rule': 'off' }],
    [{ PARSE_ERROR: 'off' }],
    [{ 'sql/dml-without-where': 'warning' }],
    [{ 'pg/require-concurrent-index': 'of' }],
    [JSON.parse('{"__proto__": "off"}')],
  ])('rejects %j', (rules) => {
    expect(() => lint('SELECT 1', { ...pg, rules: rules as NonNullable<LintOptions['rules']> })).toThrow();
  });
  it('query mode skips rules about how a migration runs', () => {
    expect(ids('ALTER TABLE t ADD a int;', { ...pg, mode: 'query' })).toEqual([]);
    expect(ids('CREATE INDEX i ON t (a);', { ...pg, mode: 'query' })).toEqual(['pg/require-concurrent-index']);
  });
});

describe('suppressions', () => {
  const pg: LintOptions = { dialect: 'postgres', version: '15' };
  it('reports names that do not exist', () => {
    expect(ids('-- lock-lint-ignore pg/require-concurent-index: typo\nCREATE INDEX i ON t (a);', pg)).toEqual([
      'INVALID_SUPPRESSION',
      'pg/require-concurrent-index',
    ]);
    expect(ids('-- lock-lint-ignore\nSELECT 1;', pg)).toEqual(['INVALID_SUPPRESSION']);
  });
  it('needs PARSE_ERROR to be named', () => {
    expect(ids('-- lock-lint-ignore pg/require-concurrent-index: x\nCREATE INDX i;', pg)).toEqual(['PARSE_ERROR']);
    expect(ids('-- lock-lint-ignore PARSE_ERROR: reviewed\nCREATE INDX i;', pg)).toEqual([]);
  });
});

describe('history across files', () => {
  it('accepts SET NOT NULL when an earlier file validated the CHECK', () => {
    const history = new SchemaHistory();
    const o: LintOptions = { dialect: 'postgres', version: '15', history };
    lint("SET lock_timeout='1s'; ALTER TABLE t ADD CONSTRAINT c CHECK (a IS NOT NULL) NOT VALID;", o);
    lint('ALTER TABLE t VALIDATE CONSTRAINT c;', o);
    expect(ids("SET lock_timeout='1s'; ALTER TABLE t ALTER a SET NOT NULL;", o)).toEqual([]);
  });
  it('does not treat a table from an earlier file as new', () => {
    const history = new SchemaHistory();
    const o: LintOptions = { dialect: 'postgres', version: '15', history };
    lint('CREATE TABLE t (a int);', o);
    expect(ids('CREATE INDEX i ON t (a);', o)).toEqual(['pg/require-concurrent-index']);
  });
});

describe('positions', () => {
  it('points at the exact clause, in UTF-16 units', () => {
    const sql = "SELECT '🚀日本' FROM t WHERE lower(a) = 'x'";
    const d = only(sql, { dialect: 'postgres', version: '15' }, 'sql/non-sargable-predicate');
    expect(sql.slice(d.column - 1)).toMatch(/^lower/);
    const m = only(sql, { dialect: 'mysql', version: '8.0.36' }, 'sql/non-sargable-predicate');
    expect(sql.slice(m.column - 1)).toMatch(/^lower/);
  });
  it('handles CRLF', () => {
    const d = only('SELECT 1;\r\n\r\nDELETE FROM t;\r\n', { dialect: 'mysql' }, 'sql/dml-without-where');
    expect([d.line, d.column]).toEqual([3, 1]);
  });
});

describe('no silent miss', () => {
  const dialects = ['mysql', 'postgres'] as const;
  it.each(dialects.flatMap((d) => ['ALTER TABLE t FOO BAR', 'CREATE INDEX', ')))', "'", '/* open', 'DROP', '\0', 'DELETE FROM', '$$ x'].map((s) => [d, s] as const)))(
    '%s: %j',
    (dialect, sql) => {
      expect(ids(sql, { dialect })).toContain('PARSE_ERROR');
    },
  );
  it('keeps checking after a broken statement', () => {
    for (const dialect of dialects) expect(ids('SELEC 1; DELETE FROM t;', { dialect })).toEqual(['PARSE_ERROR', 'sql/dml-without-where']);
  });
});

describe('catalog', () => {
  it('documents every rule for each of its dialects, with an unsafe example that triggers it', () => {
    for (const rule of ruleCatalog) {
      for (const dialect of rule.dialects) {
        const doc = rule.docs[dialect]!;
        expect(doc, rule.id).toBeDefined();
        if (rule.id === 'INVALID_SUPPRESSION') continue;
        const version = /on (8\.0\.\d+)$/.exec(doc.unsafe)?.[1];
        const o = { dialect, ...(version ? { version } : {}) };
        expect(ids(doc.unsafe, o), rule.id).toContain(rule.id);
        expect(ids(doc.safe, o), rule.id).not.toContain(rule.id);
      }
    }
  });
});
