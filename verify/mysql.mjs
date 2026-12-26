/*
 * Compares the linter with real MySQL servers:
 *  - with an explicit ALGORITHM / LOCK clause, the linter accepts a statement
 *    exactly when the server accepts it
 *  - a statement without a clause that rebuilds the table is always reported
 *  - every SQL suggestion runs on the server
 *
 * node verify/mysql.mjs [version ...]
 */
import { initialize, lint, SchemaHistory } from '../packages/core/dist/index.js';
import { docker, withContainer } from './docker.mjs';

const VERSIONS = ['8.0.11', '8.0.12', '8.0.20', '8.0.28', '8.0.29', '8.0.30', '8.0.36', '8.4'];

const CREATE_U = 'CREATE TABLE u (id INT PRIMARY KEY);';
const CREATE_T = `CREATE TABLE t (id INT PRIMARY KEY, a INT, b VARCHAR(50), c VARCHAR(50) CHARACTER SET latin1, d INT NOT NULL DEFAULT 1,
  e ENUM('x','y') NOT NULL DEFAULT 'x', n INT NULL, w VARCHAR(300), KEY kb (b)) DEFAULT CHARSET=utf8mb4;`;
const SETUP = `SET foreign_key_checks = 1; DROP TABLE IF EXISTS t, u; ${CREATE_U} ${CREATE_T} INSERT INTO t (id, a, b, c, n, w) VALUES (1, NULL, 'x', 'x', 1, 'x');`.replace(/\n/g, ' ');

const ACTIONS = [
  'ADD COLUMN z INT',
  'ADD COLUMN z INT AFTER a',
  'ADD COLUMN z INT FIRST',
  'ADD COLUMN z INT AS (a + 1) STORED',
  'ADD COLUMN z INT AS (a + 1) VIRTUAL',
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
/** Without a clause these must stay metadata changes, because no rule reports them. */
const SILENT = [
  'RENAME COLUMN a TO a2',
  'ALTER COLUMN a SET DEFAULT 5',
  'DROP INDEX kb',
  "COMMENT = 'x'",
  'AUTO_INCREMENT = 100',
  'DEFAULT CHARACTER SET latin1',
  'RENAME INDEX kb TO kb2',
  'RENAME TO t2',
];
const CLAUSES = ['ALGORITHM=INSTANT', 'ALGORITHM=INSTANT, LOCK=NONE', 'ALGORITHM=INPLACE, LOCK=NONE'];
const DDL_RULES = /^mysql\/|PARSE_ERROR/;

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
  const history = () => {
    const h = new SchemaHistory();
    lint(CREATE_U + CREATE_T, { dialect: 'mysql', version, history: h });
    return h;
  };
  const findings = (sql) =>
    lint(sql, { dialect: 'mysql', version, history: history() }).diagnostics.filter((d) => DDL_RULES.test(d.ruleId));

  const actions = [...ACTIONS, ...(atLeast(version, 16) ? SINCE_8_0_16 : [])];
  const tableId = "SELECT CONCAT('id=', table_id) FROM information_schema.innodb_tables WHERE name IN ('v/t', 'v/t2');";
  const all = [];
  for (const action of [...actions, ...SILENT]) {
    const sql = `ALTER TABLE t ${action};`;
    const found = findings(sql);
    const job = { kind: 'default', sql, found, failed: false };
    all.push(job);
    add(SETUP);
    add(`DROP TABLE IF EXISTS t2; SELECT '@${all.length - 1}'; ${tableId}`);
    add(sql, job);
    add(tableId);
    for (const d of found) {
      const fix = d.safeRewriteGuide.sql;
      if (!fix) continue;
      // Masked ENUM members and backfills that change type need real values.
      if (fix.includes("'***'")) continue;
      add(SETUP);
      const guide = { kind: 'guide', sql: fix, rule: d.ruleId, failed: false };
      all.push(guide);
      add(fix, guide);
    }
  }
  for (const action of actions) {
    for (const clause of CLAUSES) {
      const sql = `ALTER TABLE t ${action}, ${clause};`;
      const job = { kind: 'clause', sql, found: findings(sql), failed: false };
      all.push(job);
      add(SETUP);
      add(sql, job);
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
    const reported = job.found?.map((d) => d.ruleId).join(', ') || 'nothing';
    if (job.kind === 'clause' && Boolean(job.failed) !== job.found.length > 0) {
      problems.push(`${job.sql}\n    server: ${job.failed || 'accepted'}\n    linter: ${reported}`);
    } else if (job.kind === 'guide' && job.failed) {
      problems.push(`guide of ${job.rule}: ${job.sql}\n    server: ${job.failed}`);
    } else if (job.kind === 'default') {
      const [before, after] = ids.get(i);
      if (job.failed) problems.push(`${job.sql}\n    server: ${job.failed}`);
      else if (before !== after && job.found.length === 0) problems.push(`${job.sql}\n    server: rebuilt the table\n    linter: nothing`);
    }
  });
  return { checks, problems };
}

await initialize();
const versions = process.argv.slice(2).length > 0 ? process.argv.slice(2) : VERSIONS;
let failed = false;
await Promise.all(
  versions.map((version) =>
    withContainer(
      `mysql:${version}`,
      ['-e', 'MYSQL_ALLOW_EMPTY_PASSWORD=1', '-e', 'MYSQL_DATABASE=v'],
      ['--innodb-buffer-pool-size=64M', '--performance-schema=OFF'],
      (name) => docker(['exec', name, 'mysql', '-uroot', '-h127.0.0.1', '-e', 'SELECT 1', 'v']).status === 0,
      (name) => {
        const { checks, problems } = check(version, name);
        failed ||= problems.length > 0;
        console.log(`MySQL ${version}: ${checks} checks, ${problems.length} differences`);
        for (const p of problems) console.log(`  ${p}`);
      },
    ),
  ),
);
process.exitCode = failed ? 1 : 0;
