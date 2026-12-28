/*
 * Compares the linter with real MySQL servers:
 *  - with an explicit ALGORITHM / LOCK clause, the linter accepts a statement
 *    exactly when the server accepts it
 *  - a statement without a clause that rebuilds the table gets at least a
 *    warning, and one that blocks writes gets an error that says so
 *  - every SQL suggestion runs on the server
 *  - a required column that the server refuses for a table with rows is reported
 * This is repeated for tables whose state changes the answer: a FULLTEXT or
 * functional index, compression, partitions, used up row versions.
 *
 * node verify/mysql.mjs [version ...]
 */
import { initialize, lint, SchemaHistory } from '../packages/core/dist/index.js';
import { docker, fillTemplate, inBatches, MYSQL, withContainer } from './docker.mjs';

const VERSIONS = ['8.0.11', '8.0.12', '8.0.20', '8.0.28', '8.0.29', '8.0.30', '8.0.36', '8.4.8', '8.4.9', '9.0', '9.1', '9.7.1'];

const CREATE_U = 'CREATE TABLE u (id INT PRIMARY KEY);';
const COLUMNS = `id INT PRIMARY KEY, a INT, b VARCHAR(50), c VARCHAR(50) CHARACTER SET latin1, d INT NOT NULL DEFAULT 1,
  e ENUM('x','y') NOT NULL DEFAULT 'x', n INT NULL, w VARCHAR(300)`;
const CREATE_T = `CREATE TABLE t (${COLUMNS}, KEY kb (b)) DEFAULT CHARSET=utf8mb4;`;
const setup = (create) =>
  `SET foreign_key_checks = 1; DROP TABLE IF EXISTS t, t2, u; ${CREATE_U} ${create} INSERT INTO t (id, a, b, c, n, w) VALUES (1, NULL, 'x', 'x', 1, 'x');`.replace(/\n/g, ' ');

const ACTIONS = [
  'ADD COLUMN z INT',
  'ADD COLUMN z INT AFTER a',
  'ADD COLUMN z INT FIRST',
  'ADD COLUMN z INT AS (a + 1) STORED',
  'ADD COLUMN z INT AS (a + 1) VIRTUAL',
  'ADD COLUMN z INT AS (a + 1) VIRTUAL, ADD COLUMN y INT',
  'ADD COLUMN z INT AS (a + 1) VIRTUAL, ADD COLUMN y INT AFTER a',
  'ADD COLUMN z INT AS (a + 1) VIRTUAL, DROP COLUMN n',
  'ADD COLUMN z INT AS (a + 1) VIRTUAL, ADD INDEX i (a)',
  'ADD COLUMN z INT AS (a + 1) VIRTUAL, ADD INDEX i (z)',
  'ADD COLUMN z INT AS (a + 1) VIRTUAL, ADD INDEX i (a, z)',
  'RENAME TO t2, ADD INDEX i (a)',
  'RENAME TO t2, ADD COLUMN z INT',
  'RENAME TO t2, FORCE',
  'ADD COLUMN z INT UNIQUE',
  'ADD COLUMN z INT, ADD INDEX i (a)',
  'ADD COLUMN z INT, ADD COLUMN y INT',
  'DROP COLUMN a',
  'DROP COLUMN a, ADD COLUMN z INT',
  'MODIFY a BIGINT',
  'MODIFY a INT UNSIGNED',
  'MODIFY a INT AFTER d',
  'MODIFY n INT NOT NULL',
  'MODIFY b VARCHAR(60)',
  'MODIFY b VARCHAR(63)',
  'MODIFY b VARCHAR(64)',
  'MODIFY b VARCHAR(20)',
  'MODIFY w VARCHAR(500)',
  'MODIFY c VARCHAR(200) CHARACTER SET latin1',
  'MODIFY c VARCHAR(50) CHARACTER SET utf8mb4',
  'MODIFY w TEXT',
  'MODIFY a INT',
  'MODIFY b VARCHAR(50)',
  'MODIFY b VARCHAR(60) NOT NULL',
  "MODIFY e ENUM('x','y','z') NOT NULL DEFAULT 'x'",
  "MODIFY e ENUM('x','z','y') NOT NULL DEFAULT 'x'",
  'CHANGE a a2 BIGINT',
  'CONVERT TO CHARACTER SET latin1',
  'ADD INDEX i (a)',
  'ADD UNIQUE INDEX i (a)',
  'ADD FULLTEXT INDEX i (b)',
  'ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES u (id)',
  'DROP PRIMARY KEY',
  'DROP PRIMARY KEY, ADD PRIMARY KEY (d)',
  'DROP PRIMARY KEY, ADD COLUMN z INT AUTO_INCREMENT PRIMARY KEY',
  'ENGINE=InnoDB',
  'ROW_FORMAT=COMPACT',
  'FORCE',
];
/** CHECK is parsed but ignored before 8.0.16. */
const SINCE_8_0_16 = ['ADD CONSTRAINT ck CHECK (d > 0)'];
/** Expressions in an index or a default need 8.0.13. */
const SINCE_8_0_13 = ['ADD INDEX i ((a + 1))', 'ADD INDEX i ((a + 1)), ADD COLUMN z INT', 'ADD COLUMN z INT DEFAULT (1 + 1)'];
/** Metadata changes. */
const SMALL = [
  'RENAME COLUMN a TO a2',
  'ALTER COLUMN a SET DEFAULT 5',
  'DROP INDEX kb',
  "COMMENT = 'x'",
  'AUTO_INCREMENT = 100',
  'STATS_PERSISTENT = 1',
  'DEFAULT CHARACTER SET latin1',
  'RENAME INDEX kb TO kb2',
  'ALTER INDEX kb INVISIBLE',
  'RENAME TO t2',
];
/** Prisma puts all changes of a table into one statement. One action decides for all of them. */
const COMBINED = [
  'DROP COLUMN n, MODIFY d BIGINT',
  'DROP COLUMN n, MODIFY b VARCHAR(10)',
  'DROP COLUMN n, ADD INDEX i (a)',
  'DROP COLUMN n, ADD FULLTEXT INDEX ft (b)',
  'ADD COLUMN z INT, MODIFY d BIGINT',
  'ADD COLUMN z INT AFTER a, MODIFY d BIGINT',
  'ADD COLUMN z INT AFTER a, ADD INDEX i (a)',
  'ADD COLUMN z INT AFTER a, ADD FULLTEXT INDEX ft (b)',
  'ADD COLUMN z INT, ADD INDEX i (a)',
  'ADD INDEX i (a), MODIFY d BIGINT',
  'RENAME INDEX kb TO kb2, ADD COLUMN z INT',
];
/** Whole statements. Their clauses are separated by spaces. */
const INDEX_STATEMENTS = ['CREATE INDEX i ON t (a)', 'CREATE UNIQUE INDEX i ON t (a)', 'CREATE FULLTEXT INDEX i ON t (b)', 'DROP INDEX kb ON t'];

const REBUILDS = ['ADD COLUMN z INT', 'ADD COLUMN z INT AFTER a', 'DROP COLUMN a', 'DROP COLUMN b', 'MODIFY n INT NOT NULL', 'ADD INDEX i (a)', 'FORCE', 'MODIFY b VARCHAR(60)', 'MODIFY w VARCHAR(310)', 'ENGINE=InnoDB'];
/** Column a is left out, because the virtual column needs it. */
const REBUILDS_WITH_VIRTUAL = [
  ...REBUILDS.filter((a) => a !== 'DROP COLUMN a'),
  'DROP COLUMN d',
  'ADD COLUMN z INT FIRST',
  'ADD COLUMN z INT, ADD INDEX i (n)',
  'MODIFY n INT AFTER id',
  'MODIFY d BIGINT',
  'ROW_FORMAT=COMPACT',
];
const partitioned = (by) => CREATE_T.replace(/;$/, ` ${by};`);
const range = partitioned('PARTITION BY RANGE (id) (PARTITION p0 VALUES LESS THAN (10), PARTITION p1 VALUES LESS THAN (20))');

function tables(version) {
  const since = [...(atLeast(version, 13) ? SINCE_8_0_13 : []), ...(atLeast(version, 16) ? SINCE_8_0_16 : [])];
  const instantAdd = atLeast(version, 12);
  const versions = (n) => CREATE_T + Array.from({ length: n }, (_, i) => ` ALTER TABLE t ADD COLUMN x${i} INT, ALGORITHM=INSTANT;`).join('');
  return [
    { create: CREATE_T, actions: [...ACTIONS, ...SMALL, ...COMBINED, ...since], statements: [...INDEX_STATEMENTS, 'OPTIMIZE TABLE t'] },
    { create: CREATE_T.replace('KEY kb (b)', 'KEY kb (b), FULLTEXT KEY ft (w)'), actions: [...REBUILDS, 'DROP INDEX ft', 'DROP INDEX ft, ADD COLUMN z INT'] },
    { create: CREATE_T.replace(/;$/, ' ROW_FORMAT=COMPRESSED;'), actions: [...REBUILDS, 'ROW_FORMAT=DYNAMIC, ADD COLUMN z INT'] },
    { create: CREATE_T.replace('w VARCHAR(300)', 'w VARCHAR(300), g INT AS (a + 1) VIRTUAL'), actions: [...REBUILDS_WITH_VIRTUAL, 'DROP COLUMN g', 'DROP COLUMN g, DROP COLUMN n', 'DROP COLUMN g, ADD INDEX i (a)', 'DROP COLUMN g, ADD COLUMN z INT AFTER a', 'DROP COLUMN g, ADD COLUMN z INT', 'ADD INDEX i (g)', 'ADD COLUMN z INT AS (d + 1) VIRTUAL'] },
    { create: CREATE_T.replace('w VARCHAR(300)', 'w VARCHAR(300), g INT AS (a + 1) VIRTUAL, KEY kg (g)'), actions: [...REBUILDS_WITH_VIRTUAL, 'DROP COLUMN g', 'DROP INDEX kg', 'DROP INDEX kg, ADD COLUMN z INT AFTER a'] },
    {
      create: CREATE_T.replace('w VARCHAR(300)', 'w VARCHAR(300), g INT AS (a + 1) VIRTUAL, h INT, k INT'),
      actions: ['DROP COLUMN h', 'DROP COLUMN n', 'ADD COLUMN z INT AFTER h', 'ADD COLUMN z INT AFTER g', 'ADD COLUMN z INT AFTER n', 'ADD COLUMN z INT AFTER w', 'DROP COLUMN g, ADD COLUMN z INT', 'DROP COLUMN g, ADD COLUMN z INT AFTER h', 'DROP COLUMN h, ADD COLUMN z INT', 'DROP COLUMN n, ADD COLUMN z INT', 'DROP COLUMN n, DROP COLUMN h', 'DROP COLUMN n, ADD COLUMN z INT AFTER a', 'DROP COLUMN n, ADD COLUMN z INT AFTER h', 'MODIFY k INT AFTER g', 'MODIFY k INT AFTER n'],
    },
    ...(atLeast(version, 13) ? [{ create: CREATE_T.replace('KEY kb (b)', 'KEY kb (b), KEY kf ((n + 1))'), actions: ['ADD COLUMN z INT', 'ADD COLUMN z INT AFTER a', 'DROP COLUMN w', 'DROP INDEX kf', 'DROP INDEX kf, ADD COLUMN z INT', 'ADD INDEX i (a)', 'FORCE'] }] : []),
    {
      create: range,
      partitions: true,
      actions: ['ADD PARTITION (PARTITION p2 VALUES LESS THAN (30))', 'DROP PARTITION p1', 'REORGANIZE PARTITION p1 INTO (PARTITION p1 VALUES LESS THAN (25))', 'TRUNCATE PARTITION p1', 'REMOVE PARTITIONING', 'ADD COLUMN z INT'],
    },
    { create: partitioned('PARTITION BY HASH (id) PARTITIONS 4'), partitions: true, actions: ['COALESCE PARTITION 1', 'ADD PARTITION PARTITIONS 1'] },
    ...(instantAdd ? [{ create: versions(63), actions: ['ADD COLUMN z INT'] }, { create: versions(64), actions: ['ADD COLUMN z INT', 'DROP COLUMN a'] }] : []),
  ];
}

/** Type and a value for it, added as NOT NULL without a default to a table with rows. */
const REQUIRED = [
  ['DATE', 'NOW()'], ['DATETIME', 'NOW()'], ['DATETIME(3)', 'NOW(3)'], ['TIMESTAMP', 'NOW()'], ['TIME', 'NOW()'], ['YEAR', '2026'], ['INT', '1'], ['DECIMAL(5,2)', '1'],
  ['VARCHAR(10)', "'x'"], ['TEXT', "'x'"], ['JSON', "'{}'"], ["ENUM('p','q')", "'p'"], ['GEOMETRY', 'POINT(1, 1)'], ['POINT', 'POINT(1, 1)'],
];
const REQUIRED_RULE = 'sql/required-column-without-default';
const CLAUSES = [['ALGORITHM=INSTANT'], ['ALGORITHM=INSTANT', 'LOCK=NONE'], ['ALGORITHM=INPLACE', 'LOCK=NONE'], ['LOCK=NONE']];
const DDL_RULES = /^mysql\/|PARSE_ERROR|UNCHECKED_STATEMENT/;

function atLeast(version, patch) {
  const [major, minor, p = 0] = version.split('.').map(Number);
  return major > 8 || minor > 0 || p >= patch;
}

function check(version, name) {
  const lines = [];
  /** Script line -> job. mysql reports the line of each failed statement. */
  const jobs = new Map();
  const add = (sql, job) => {
    lines.push(sql.replace(/--[^\n]*\n/g, '').replace(/\n/g, ' '));
    if (job) jobs.set(lines.length, job);
  };
  const tableId = "SELECT CONCAT('id=', table_id) FROM information_schema.innodb_tables WHERE name IN ('v/t', 'v/t2');";
  const all = [];
  for (const { create, actions, statements = [], partitions } of tables(version)) {
    const label = create === CREATE_T ? '' : `   [${create.replace(COLUMNS, '...').slice(0, 160)}]`;
    const findings = (sql) => {
      const history = new SchemaHistory();
      lint(CREATE_U + create, { dialect: 'mysql', version, history });
      return lint(sql, { dialect: 'mysql', version, history }).diagnostics.filter((d) => DDL_RULES.test(d.ruleId));
    };
    for (const [base, separator] of [...actions.map((a) => [`ALTER TABLE t ${a}`, ', ']), ...statements.map((s) => [s, ' '])]) {
      const sql = `${base};`;
      const found = findings(sql);
      const job = { kind: 'default', sql, label, found, partitions, failed: false, accepted: [] };
      all.push(job);
      add(setup(create));
      add(`SELECT '@${all.length - 1}'; ${tableId}`);
      add(sql, job);
      add(tableId);
      for (const d of found) {
        const fix = d.safeRewriteGuide.sql;
        if (!fix) continue;
        add(setup(create));
        const guide = { kind: 'guide', sql: fix, label, rule: d.ruleId, failed: false };
        all.push(guide);
        add(fix, guide);
      }
      if (base.startsWith('OPTIMIZE')) continue;
      for (const clause of CLAUSES) {
        // Partition actions take the clause in front.
        const parts = / PARTITION/.test(base) ? base.replace('ALTER TABLE t ', `ALTER TABLE t ${clause.join(', ')}, `) : [base, ...clause].join(separator);
        const withClause = { kind: 'clause', sql: `${parts};`, label, found: findings(`${parts};`), failed: false };
        all.push(withClause);
        job.accepted.push(withClause);
        add(setup(create));
        add(withClause.sql, withClause);
      }
    }
  }

  const r = docker(['exec', '-i', name, 'mysql', '-N', '-f', '-uroot', '-h127.0.0.1', 'v'], lines.join('\n'));
  for (const m of r.stderr.matchAll(/ERROR (\d+)[^\n]*? at line (\d+): ([^\n]*)/g)) {
    const job = jobs.get(Number(m[2]));
    if (!job) throw new Error(`Unexpected failure: ${m[0]}`);
    job.failed = `${m[1]} ${m[3]}`;
  }
  const ids = new Map();
  let current;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('@')) ids.set((current = Number(line.slice(1))), []);
    else if (line.startsWith('id=')) ids.get(current).push(line);
  }

  const problems = [];
  let checks = 0;
  all.forEach((job, i) => {
    checks++;
    const reported = job.found?.map((d) => `${d.ruleId} (${d.severity})`).join(', ') || 'nothing';
    const problem = (server) => problems.push(`${job.sql}${job.label}\n    server: ${server}\n    linter: ${reported}`);
    // This rule is about a bug, not about what the server accepts.
    const errors = job.found?.filter((d) => d.severity === 'error' && d.ruleId !== 'mysql/instant-ddl-bug') ?? [];
    if (job.kind === 'clause') {
      if (Boolean(job.failed) !== errors.length > 0) problem(job.failed || 'accepted');
    } else if (job.kind === 'guide') {
      if (job.failed) problems.push(`guide of ${job.rule}: ${job.sql}${job.label}\n    server: ${job.failed}`);
    } else if (job.failed) {
      problem(job.failed);
    } else {
      const [before, after] = ids.get(i);
      if (!job.partitions && before !== after && !job.found.some((d) => d.severity !== 'info')) problem('rebuilt the table');
      // Writes go on only where INSTANT or LOCK=NONE is accepted.
      // A rename alone takes no other lock clause, and is instant all the same.
      if (job.accepted.length === 0 || job.sql === 'ALTER TABLE t RENAME TO t2;') return;
      const blocks = job.accepted.every((c) => c.failed);
      if (blocks !== errors.some((d) => d.lockImpact.blocksWrites)) problem(blocks ? 'blocks writes' : 'can run without blocking writes');
    }
  });
  for (const [type, value] of REQUIRED) {
    for (const rest of ['', ' AFTER id', ', ADD COLUMN y INT', ', ADD INDEX i (a)', ', ALGORITHM=INSTANT', ', ALGORITHM=INPLACE, LOCK=NONE']) {
      if (rest.includes('INSTANT') && !atLeast(version, 12)) continue;
      const sql = `ALTER TABLE t ADD COLUMN z ${type} NOT NULL${rest};`;
      const server = (text) => {
        const r = docker(['exec', '-i', name, 'mysql', '-uroot', '-h127.0.0.1', 'v'], `${setup(CREATE_T)}\n${text}`);
        return r.status === 0 ? undefined : r.stderr.trim();
      };
      const history = new SchemaHistory();
      lint(CREATE_U + CREATE_T, { dialect: 'mysql', version, history });
      const { diagnostics } = lint(sql, { dialect: 'mysql', version, history });
      const refused = server(sql);
      const found = diagnostics.find((d) => d.ruleId === REQUIRED_RULE);
      checks++;
      if (Boolean(refused) !== Boolean(found)) problems.push(`${sql}\n    server: ${refused ?? 'accepted'}\n    linter: ${found ? 'reported' : 'not reported'}`);
      const suggested = diagnostics.flatMap((d) => [d.safeRewriteGuide.sql ?? [], d === found && rest === '' ? fillTemplate(d.safeRewriteGuide.template, value) : []].flat());
      for (const fix of suggested) {
        checks++;
        const failure = server(fix);
        if (failure) problems.push(`guide for ${sql} ${fix}\n    server: ${failure}`);
      }
    }
  }
  return { checks, problems };
}

await initialize();
const versions = process.argv.slice(2).length > 0 ? process.argv.slice(2) : VERSIONS;
let failed = false;
await inBatches(versions, (version) =>
    withContainer(
      `mysql:${version}`,
      MYSQL.options,
      MYSQL.server,
      MYSQL.ready,
      (name) => {
        const { checks, problems } = check(version, name);
        failed ||= problems.length > 0;
        console.log(`MySQL ${version}: ${checks} checks, ${problems.length} differences`);
        for (const p of problems) console.log(`  ${p}`);
      },
    ),
);
process.exitCode = failed ? 1 : 0;
