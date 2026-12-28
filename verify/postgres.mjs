/*
 * Compares the linter with real PostgreSQL servers: table rewrites, scans of
 * the table under a lock that blocks writes, lock levels, required columns that
 * a table with rows refuses, and whether every SQL suggestion runs.
 *
 * node verify/postgres.mjs [version ...]
 */
import { initialize, lint, SchemaHistory } from '../packages/core/dist/index.js';
import { docker, fillTemplate, inBatches, POSTGRES, withContainer } from './docker.mjs';

const VERSIONS = ['14', '15', '16', '17', '18'];
const CREATE = `CREATE TABLE u (id int PRIMARY KEY);
CREATE DOMAIN positive AS int CHECK (value > 0);
CREATE DOMAIN plain AS int;
CREATE TABLE t (id int PRIMARY KEY, a varchar(50), b int, c numeric(10,2), d text, e timestamp, f int REFERENCES u (id));`;
const SETUP = `DROP TABLE IF EXISTS t, t2, t3, u CASCADE; DROP DOMAIN IF EXISTS positive, plain; DROP SEQUENCE IF EXISTS t_z_seq; ${CREATE} CREATE INDEX ta ON t (a); CREATE INDEX tb ON t (b);
ALTER TABLE t ADD CONSTRAINT nn CHECK (d IS NOT NULL) NOT VALID;
INSERT INTO u SELECT generate_series(1, 200);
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
  'ALTER TABLE t ADD z uuid DEFAULT gen_random_uuid()',
  'ALTER TABLE t ADD z float DEFAULT random()',
  'ALTER TABLE t ADD z timestamptz DEFAULT now()',
  'ALTER TABLE t ADD z timestamptz DEFAULT clock_timestamp()',
  'ALTER TABLE t ADD z text DEFAULT md5(random()::text)',
  "ALTER TABLE t ADD z timestamptz DEFAULT now() + interval '1 day'",
  "ALTER TABLE t ADD z jsonb NOT NULL DEFAULT '{}'",
  'ALTER TABLE t ADD z int[] DEFAULT ARRAY[1, 2]',
  'ALTER TABLE t ADD z text DEFAULT CURRENT_USER',
  'ALTER TABLE t ADD z bigserial',
  'ALTER TABLE t ADD z int GENERATED ALWAYS AS IDENTITY',
  'ALTER TABLE t ADD z int GENERATED ALWAYS AS (b + 1) STORED',
  'ALTER TABLE t ADD z positive',
  'ALTER TABLE t ADD z positive DEFAULT 5',
  'ALTER TABLE t ADD z plain',
  'ALTER TABLE t ADD z int UNIQUE',
  'ALTER TABLE t ADD z int REFERENCES u (id)',
  'ALTER TABLE t ADD z int DEFAULT 1 REFERENCES u (id)',
  'ALTER TABLE t ADD z int DEFAULT 1 CHECK (z > 0)',
  'ALTER TABLE t ADD CHECK (b > 0)',
  'ALTER TABLE t ADD FOREIGN KEY (b) REFERENCES u (id)',
  'ALTER TABLE t ADD UNIQUE (b)',
  'ALTER TABLE t ADD CONSTRAINT x EXCLUDE USING btree (b WITH =)',
  'ALTER TABLE t DROP CONSTRAINT t_pkey, ADD PRIMARY KEY (b)',
  'ALTER TABLE t SET UNLOGGED',
  'ALTER TABLE t REPLICA IDENTITY FULL',
  'CLUSTER t USING ta',
  'REINDEX TABLE t',
  'REINDEX INDEX ta',
  'CREATE UNIQUE INDEX i ON t (b)',
  'CREATE TRIGGER g BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()',
  'CREATE POLICY y ON t USING (true)',
  'CREATE TABLE t3 (id int REFERENCES t (id))',
  'LOCK TABLE t IN SHARE MODE',
];
/** Run before an UPDATE in the same transaction. */
const BEFORE_SLOW = [
  'ALTER TABLE t ADD z int',
  'ALTER TABLE t ADD CONSTRAINT x CHECK (b > 0) NOT VALID',
  'ALTER TABLE t ADD CONSTRAINT x FOREIGN KEY (b) REFERENCES u (id) NOT VALID',
  'ALTER TABLE t ALTER b SET STATISTICS 100',
  'ALTER TABLE t ALTER b SET DEFAULT 1',
  'ALTER TABLE t SET (fillfactor = 80)',
  'ALTER TABLE t RENAME b TO b2',
  'CREATE INDEX i ON t (b)',
  'CREATE TRIGGER g BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()',
  "COMMENT ON TABLE t IS 'x'",
  'ANALYZE t',
  'SELECT count(*) FROM t',
];
const ONE_QUERY = [
  'CREATE INDEX CONCURRENTLY i ON t (d)',
  '-- CreateIndex\nCREATE INDEX CONCURRENTLY i ON t (d);\n',
  "SET lock_timeout = '5s'; CREATE INDEX CONCURRENTLY i ON t (d)",
  'CREATE INDEX CONCURRENTLY i ON t (d); CREATE INDEX CONCURRENTLY j ON t (e)',
  'BEGIN; COMMIT; CREATE INDEX CONCURRENTLY i ON t (d)',
  'DROP INDEX CONCURRENTLY ta',
  'DROP INDEX CONCURRENTLY ta; SELECT 1',
];
/** Added to a table with rows, with a value to fill the column. */
const REQUIRED = [
  ['timestamp(3) NOT NULL', 'now()'], ['int NOT NULL', '1'], ['int NOT NULL DEFAULT NULL', '1'], ['int NOT NULL DEFAULT NULL::int', '1'], ['int NOT NULL DEFAULT 1'], ['int'], ['int DEFAULT NULL'],
  ['timestamptz NOT NULL DEFAULT now()'], ['serial NOT NULL'], ['int NOT NULL GENERATED ALWAYS AS IDENTITY'], ['int NOT NULL GENERATED ALWAYS AS (id + 1) STORED'],
];
const BLOCKING = ['AccessExclusiveLock', 'ShareRowExclusiveLock'];

const PROBE = `CREATE OR REPLACE FUNCTION probe(q text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE t oid := 't'::regclass; o oid := pg_relation_filenode('t'); l text;
  scans bigint := pg_stat_get_xact_numscans('t'::regclass);
BEGIN
  BEGIN
    EXECUTE q;
    SELECT string_agg(DISTINCT mode, ',') INTO l FROM pg_locks WHERE pid = pg_backend_pid() AND relation = t;
    RAISE EXCEPTION 'R|%|%|%', CASE WHEN o IS DISTINCT FROM pg_relation_filenode(t) AND q !~ '^(TRUNCATE|DROP TABLE)' THEN 'rewrite' ELSE 'keep' END, l,
      CASE WHEN pg_stat_get_xact_numscans(t) > scans THEN 'scan' ELSE 'no scan' END;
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
  const out = psql(STATEMENTS.map((s) => `SELECT probe($q$${s}$q$);`).join('\n')).stdout.trim().split('\n');
  STATEMENTS.forEach((sql, i) => {
    const [, rewrite, locks = '', scan] = out[i].split('|');
    if (scan === undefined) throw new Error(`${sql}: ${out[i]}`);
    const { diagnostics } = lint(sql, options());
    const has = (rule) => diagnostics.some((d) => d.ruleId === rule);
    const expectations = [
      ['pg/alter-column-type-rewrite', rewrite === 'rewrite' && / TYPE /.test(sql)],
      ['pg/table-rewrite', rewrite === 'rewrite' && !/ TYPE /.test(sql)],
      ['pg/require-concurrent-index', /INDEX|UNIQUE|PRIMARY KEY|EXCLUDE/.test(sql)],
      // These statements have a rule of their own that says not to run them.
      ['pg/missing-lock-timeout', !/INDEX|CLUSTER t/.test(sql) && BLOCKING.some((l) => locks.split(',').includes(l))],
    ];
    // Reading the whole table under a lock that stops writes is what the errors are about.
    const slow = scan === 'scan' && locks.split(',').some((l) => /^(Share|ShareRowExclusive|AccessExclusive)Lock$/.test(l));
    const error = diagnostics.some((d) => d.severity === 'error' && d.lockImpact.blocksWrites);
    checks++;
    // DROP INDEX is reported for the queue it causes. TRUNCATE reads the table after it is empty.
    if (error !== slow && !/^(DROP INDEX|TRUNCATE)/.test(sql)) problems.push(`${sql}\n    server: ${out[i]}\n    linter: ${error ? 'error' : 'no error'}`);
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
  for (const sql of BEFORE_SLOW) {
    checks++;
    const locks = psql(`${SETUP}\nBEGIN; ${sql}; UPDATE u SET id = id; SELECT 'L|' || string_agg(DISTINCT mode, ',') FROM pg_locks WHERE pid = pg_backend_pid() AND relation = 't'::regclass; ROLLBACK;`, true);
    const held = /^L\|(.*)$/m.exec(locks.stdout)?.[1]?.split(',') ?? [];
    if (locks.status !== 0) throw new Error(`${sql}: ${locks.stderr}`);
    const blocks = held.some((l) => /^(Share|ShareRowExclusive|Exclusive|AccessExclusive)Lock$/.test(l));
    const reported = lint(`${sql}; UPDATE u SET id = id;`, { ...options(), singleTransaction: true }).diagnostics.some((d) => d.ruleId === 'pg/long-lock-in-transaction');
    if (blocks !== reported) problems.push(`${sql}; UPDATE ...\n    server holds: ${held.join(', ') || 'nothing'}\n    linter: ${reported ? 'reported' : 'not reported'}`);
  }
  // Prisma sends a file as one query, as "psql -c" does. Several statements are then one transaction.
  for (const sql of ONE_QUERY) {
    checks++;
    psql(SETUP, true);
    const run = docker(['exec', name, 'psql', '-U', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
    const refused = lint(sql, { ...options(), runner: 'prisma' }).diagnostics.some((d) => d.ruleId === 'pg/require-concurrent-index' && d.severity === 'error');
    if ((run.status !== 0) !== refused) problems.push(`as one query: ${sql}\n    server: ${run.stderr.trim() || 'accepted'}\n    linter: ${refused ? 'reported' : 'not reported'}`);
  }
  for (const [definition, value] of REQUIRED) {
    const sql = `ALTER TABLE t ADD COLUMN z ${definition};`;
    const server = (text) => {
      const r = psql(`${SETUP}\n${text}`, true);
      return r.status === 0 ? undefined : r.stderr.trim();
    };
    const refused = server(sql);
    const found = lint(sql, options()).diagnostics.find((d) => d.ruleId === 'sql/required-column-without-default');
    checks++;
    if (Boolean(refused) !== Boolean(found)) problems.push(`${sql}\n    server: ${refused ?? 'accepted'}\n    linter: ${found ? 'reported' : 'not reported'}`);
    if (!found) continue;
    checks++;
    const failure = server(fillTemplate(found.safeRewriteGuide.template, value));
    if (failure) problems.push(`template for ${sql}\n    server: ${failure}`);
  }
  return { checks, problems };
}

await initialize();
const versions = process.argv.slice(2).length > 0 ? process.argv.slice(2) : VERSIONS;
let failed = false;
await inBatches(versions, (version) =>
    withContainer(
      `postgres:${version}`,
      POSTGRES.options,
      POSTGRES.server,
      POSTGRES.ready,
      (name) => {
        const { checks, problems } = check(version, name);
        failed ||= problems.length > 0;
        console.log(`PostgreSQL ${version}: ${checks} checks, ${problems.length} differences`);
        for (const p of problems) console.log(`  ${p}`);
      },
    ),
);
process.exitCode = failed ? 1 : 0;
