/*
 * Compares the linter with real PostgreSQL servers: table rewrites, lock
 * levels, and whether every SQL suggestion runs.
 *
 * node verify/postgres.mjs [version ...]
 */
import { initialize, lint, SchemaHistory } from '../packages/core/dist/index.js';
import { docker, withContainer } from './docker.mjs';

const VERSIONS = ['14', '15', '16', '17', '18'];
const CREATE = `CREATE TABLE u (id int PRIMARY KEY);
CREATE TABLE t (id int PRIMARY KEY, a varchar(50), b int, c numeric(10,2), d text, e timestamp, f int REFERENCES u (id));`;
const SETUP = `DROP TABLE IF EXISTS t, t2, u CASCADE; ${CREATE} CREATE INDEX ta ON t (a); CREATE INDEX tb ON t (b);
ALTER TABLE t ADD CONSTRAINT nn CHECK (d IS NOT NULL) NOT VALID;
INSERT INTO t SELECT g, 'x', g, g, 'x', now(), NULL FROM generate_series(1, 200) g;`;

const STATEMENTS = [
  'ALTER TABLE t ALTER a TYPE varchar(100)',
  'ALTER TABLE t ALTER a TYPE varchar(20)',
  'ALTER TABLE t ALTER a TYPE text',
  'ALTER TABLE t ALTER b TYPE text',
  'ALTER TABLE t ALTER b TYPE bigint',
  'ALTER TABLE t ALTER c TYPE numeric(12,2)',
  'ALTER TABLE t ALTER c TYPE numeric(12,3)',
  'ALTER TABLE t ALTER c TYPE numeric',
  'ALTER TABLE t ALTER d TYPE varchar',
  'ALTER TABLE t ALTER d TYPE varchar(10)',
  'ALTER TABLE t ALTER e TYPE timestamp(3)',
  'ALTER TABLE t ALTER b SET NOT NULL',
  'ALTER TABLE t ADD CONSTRAINT k CHECK (b IS NOT NULL) NOT VALID',
  'ALTER TABLE t VALIDATE CONSTRAINT nn',
  'ALTER TABLE t DROP CONSTRAINT nn',
  'ALTER TABLE t ADD FOREIGN KEY (b) REFERENCES u (id) NOT VALID',
  'ALTER TABLE t ADD z int DEFAULT 5',
  'ALTER TABLE t DROP COLUMN b',
  'ALTER TABLE t RENAME b TO bb',
  'ALTER TABLE t RENAME TO t2',
  'ALTER TABLE t ALTER b SET DEFAULT 1',
  'ALTER TABLE t ALTER b SET STATISTICS 100',
  'ALTER TABLE t ALTER b SET (n_distinct = 5)',
  'ALTER TABLE t SET (fillfactor = 80)',
  'ALTER TABLE t CLUSTER ON ta',
  'ALTER TABLE t DISABLE TRIGGER ALL',
  'ALTER TABLE t DISABLE TRIGGER USER',
  'ALTER TABLE t ENABLE ROW LEVEL SECURITY',
  'TRUNCATE t',
  'DROP TABLE t',
  'CREATE INDEX i ON t (b)',
  'DROP INDEX ta',
];
const BLOCKING = ['AccessExclusiveLock', 'ShareRowExclusiveLock'];

const PROBE = `CREATE OR REPLACE FUNCTION probe(q text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE t oid := 't'::regclass; o oid := pg_relation_filenode('t'); l text;
BEGIN
  BEGIN
    EXECUTE q;
    SELECT string_agg(DISTINCT mode, ',') INTO l FROM pg_locks WHERE pid = pg_backend_pid() AND relation = t;
    RAISE EXCEPTION 'R|%|%', CASE WHEN o IS DISTINCT FROM pg_relation_filenode(t) AND q !~ '^(TRUNCATE|DROP TABLE)' THEN 'rewrite' ELSE 'keep' END, l;
  EXCEPTION WHEN raise_exception THEN RETURN sqlerrm;
  END;
END $$;`;

function check(version, name) {
  const psql = (sql, stop = false) =>
    docker(['exec', '-i', name, 'psql', '-U', 'postgres', '-qAt', '-v', `ON_ERROR_STOP=${stop ? 1 : 0}`], sql);
  const options = () => {
    const history = new SchemaHistory();
    lint(CREATE, { dialect: 'postgres', version, history });
    return { dialect: 'postgres', version, history };
  };
  const setup = psql(SETUP + PROBE, true);
  if (setup.status !== 0) throw new Error(setup.stderr);

  const problems = [];
  let checks = 0;
  const out = psql(STATEMENTS.map((s) => `SELECT probe('${s}');`).join('\n')).stdout.trim().split('\n');
  STATEMENTS.forEach((sql, i) => {
    const [, rewrite, locks = ''] = out[i].split('|');
    const { diagnostics } = lint(sql, options());
    const has = (rule) => diagnostics.some((d) => d.ruleId === rule);
    const expectations = [
      ['pg/alter-column-type-rewrite', rewrite === 'rewrite'],
      ['pg/require-concurrent-index', /^(CREATE|DROP) INDEX/.test(sql)],
      // Index statements have their own rule, so the timeout rule leaves them alone.
      ['pg/missing-lock-timeout', !/INDEX/.test(sql) && BLOCKING.some((l) => locks.split(',').includes(l))],
    ];
    for (const [rule, expected] of expectations) {
      checks++;
      if (has(rule) !== expected) problems.push(`${sql}\n    server: ${out[i]}\n    linter: ${rule} ${has(rule) ? 'reported' : 'not reported'}`);
    }
    for (const d of diagnostics) {
      if (!d.safeRewriteGuide.sql) continue;
      checks++;
      const run = psql(`${SETUP}\n${d.safeRewriteGuide.sql}`, true);
      if (run.status !== 0) problems.push(`guide of ${d.ruleId}: ${d.safeRewriteGuide.sql}\n    server: ${run.stderr.trim()}`);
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
      `postgres:${version}`,
      ['-e', 'POSTGRES_PASSWORD=verify'],
      [],
      (name) => docker(['exec', name, 'psql', '-U', 'postgres', '-h127.0.0.1', '-c', 'SELECT 1']).status === 0,
      (name) => {
        const { checks, problems } = check(version, name);
        failed ||= problems.length > 0;
        console.log(`PostgreSQL ${version}: ${checks} checks, ${problems.length} differences`);
        for (const p of problems) console.log(`  ${p}`);
      },
    ),
  ),
);
process.exitCode = failed ? 1 : 0;
