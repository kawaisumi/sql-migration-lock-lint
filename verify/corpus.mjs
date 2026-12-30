/*
 * Runs the linter on the real migrations of public projects before a release:
 *  - a migration must not crash it, and must not take long
 *  - what the server does to tables that existed before a file (table rewrites,
 *    index builds, scans, columns or tables that go away, required columns that
 *    a table with rows refuses) must have a finding on that table
 *  - with --against, every verdict that differs from the published version is listed
 *
 * node verify/corpus.mjs [--cli <dist/main.js of the version to test>] [--against <dist/main.js of the published version>] [--keep <dir>] [part of a project name ...]
 *
 * The downloaded packages are untrusted. Only .sql files and the text files of the migration tools are taken out of
 * them, nothing is installed, and the SQL runs in a throwaway container without a network.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { docker, MYSQL, POSTGRES, withContainer } from './docker.mjs';

const { values: flags, positionals } = parseArgs({ allowPositionals: true, options: { cli: { type: 'string' }, against: { type: 'string' }, keep: { type: 'string' } } });
const CLI = resolve(flags.cli ?? fileURLToPath(new URL('../packages/cli/dist/main.js', import.meta.url)));
const work = resolve(flags.keep ?? mkdtempSync(join(tmpdir(), 'lock-lint-corpus-')));
const MAVEN = 'https://repo1.maven.org/maven2';

const json = async (url) => (await get(url)).json();
async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r;
}
const npm = async (name) => {
  const { version, dist } = await json(`https://registry.npmjs.org/${name}/latest`);
  return { version, url: dist.tarball };
};
const pypi = async (name) => {
  const { info, urls } = await json(`https://pypi.org/pypi/${name}/json`);
  return { version: info.version, url: urls.find((u) => u.packagetype === 'bdist_wheel').url };
};
const maven = (path, version) => ({ version, url: `${MAVEN}/${path}/${version}/${basename(path)}-${version}.jar` });

/** Numbers in names count as numbers: 7.9 comes before 7.10. */
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
/** "7.8_patch_..." belongs before "7.8_to_7.9". */
const camundaOrder = (a, b) => natural(a.replace('_to_', '_z_'), b.replace('_to_', '_z_'));
const camunda = (db) => ({
  name: `camunda (${db})`,
  dialect: db === 'mysql' ? 'mysql' : 'postgres',
  sources: [
    // The schema of the oldest version on Maven Central, and all upgrades since.
    { from: maven('org/camunda/bpm/camunda-engine', '7.1.0-Final'), take: new RegExp(`/db/create/activiti\\.${db}\\.create\\.\\w+\\.sql$`), as: (f) => `0-${['engine', 'history', 'identity'].findIndex((k) => f.includes(`create.${k}`))}-${f}` },
    { from: maven('org/camunda/bpm/camunda-engine', '7.23.0'), take: new RegExp(`/db/upgrade/${db}_engine_7\\.(?!0_|1_patch).*\\.sql$`), as: (f) => f },
  ],
  order: camundaOrder,
});
const CORPORA = [
  {
    name: 'litellm (Prisma)',
    dialect: 'postgres',
    tool: 'check',
    singleTransaction: true,
    sources: [{ from: () => pypi('litellm-proxy-extras'), take: /\/migrations\/([^/]+\/migration\.sql|migration_lock\.toml)$/, as: (_, path) => path.replace(/^.*\/migrations\//, 'prisma/migrations/') }],
  },
  {
    name: 'paperclip (Drizzle)',
    dialect: 'postgres',
    tool: 'check',
    singleTransaction: true,
    sources: [{ from: () => npm('@paperclipai/db'), take: /^package\/dist\/migrations\/([^/]+\.sql|meta\/_journal\.json)$/, as: (_, path) => path.replace('package/dist/migrations/', 'drizzle/') }],
  },
  camunda('postgres'),
  camunda('mysql'),
];
const VERSIONS = { postgres: '16', mysql: '8.0.36' };

const run = (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1e9, ...options });

/** Reads single members of the archive. Nothing decides on its own where a file goes. */
async function extract(corpus, dir) {
  for (const { from, take, as } of corpus.sources) {
    const { version, url } = typeof from === 'function' ? await from() : from;
    const archive = join(work, basename(new URL(url).pathname));
    writeFileSync(archive, Buffer.from(await (await get(url)).arrayBuffer()));
    const tar = archive.endsWith('.tgz');
    const members = run(tar ? 'tar' : 'unzip', tar ? ['tzf', archive] : ['-Z1', archive]).stdout.split('\n').filter((m) => take.test(m) && /^[\w./@-]+$/.test(m));
    if (members.length === 0) throw new Error(`${url} has no migrations any more.`);
    for (const member of members) {
      const target = resolve(dir, as(basename(member), member));
      if (!target.startsWith(`${dir}/`)) throw new Error(`${member} leaves the directory.`);
      const { stdout } = run(tar ? 'tar' : 'unzip', tar ? ['xzOf', archive, member] : ['-p', archive, member]);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, stdout);
    }
    console.log(`${corpus.name}: ${version}, ${members.length} files`);
  }
}

function lintAll(cli, corpus, dir, files) {
  const args = corpus.tool === 'check' ? ['check', '.'] : ['lint', ...files, '-d', corpus.dialect];
  const started = performance.now();
  const r = run(process.execPath, [cli, ...args, '--version', VERSIONS[corpus.dialect], '--format', 'json'], { cwd: dir });
  const seconds = (performance.now() - started) / 1000;
  if (r.status !== 0 && r.status !== 1) return { error: r.stderr.trim() || `exit ${r.status}`, seconds };
  return { results: new Map(JSON.parse(r.stdout).results.map((x) => [x.file, x])), seconds };
}

const SNAPSHOT = `SELECT json_build_object(
  'tables', (SELECT json_object_agg(c.oid, json_build_array(c.relname, c.relfilenode)) FROM pg_class c WHERE relkind = 'r' AND c.oid >= 16384),
  'indexes', (SELECT json_agg(json_build_array(indrelid, indexrelid::regclass)) FROM pg_index WHERE indrelid >= 16384),
  'constraints', (SELECT json_agg(json_build_array(conrelid, conname)) FROM pg_constraint WHERE contype IN ('c', 'f') AND convalidated AND conrelid >= 16384),
  'columns', (SELECT json_agg(json_build_array(attrelid, attname, attnotnull, atthasdef OR attidentity <> '')) FROM pg_attribute JOIN pg_class c ON c.oid = attrelid WHERE relkind = 'r' AND attnum > 0 AND NOT attisdropped AND c.oid >= 16384));`;

/** [table, what happened] for tables that existed before. */
function postgresEvents(before, after, concurrent) {
  const events = [];
  const tables = before.tables ?? {};
  const fresh = (kind, depth) => {
    const key = (x) => JSON.stringify(x.slice(0, depth));
    const had = new Set((before[kind] ?? []).map(key));
    return (after[kind] ?? []).filter((x) => tables[x[0]] && !had.has(key(x)));
  };
  for (const [oid, [name, file]] of Object.entries(tables)) {
    const now = after.tables?.[oid];
    if (!now) events.push([name, 'table dropped']);
    else if (now[1] !== file) events.push([name, 'table rewritten or truncated']);
  }
  const name = (x) => tables[x[0]][0];
  if (!concurrent) for (const x of fresh('indexes', 2)) events.push([name(x), `index ${x[1]} built`]);
  for (const x of fresh('constraints', 2)) events.push([name(x), `constraint ${x[1]} validated`]);
  const old = new Map((before.columns ?? []).map((x) => [`${x[0]} ${x[1]}`, x]));
  const count = (list) => (list ?? []).reduce((all, [oid]) => all.set(String(oid), (all.get(String(oid)) ?? 0) + 1), new Map());
  const [columnsBefore, columnsAfter] = [count(before.columns), count(after.columns)];
  for (const x of fresh('columns', 2)) if (x[2] && !x[3]) events.push([name(x), `required column ${x[1]} without a default added`]);
  for (const x of after.columns ?? []) if (x[2] && old.get(`${x[0]} ${x[1]}`)?.[2] === false) events.push([name(x), `${x[1]} set to NOT NULL`]);
  for (const oid of Object.keys(tables)) if (after.tables?.[oid] && (columnsAfter.get(oid) ?? 0) < (columnsBefore.get(oid) ?? 0)) events.push([tables[oid][0], 'column dropped']);
  return events;
}

async function replayPostgres(corpus, dir, files) {
  return withContainer(`postgres:${VERSIONS.postgres}`, [...POSTGRES.options, '--network', 'none'], POSTGRES.server, POSTGRES.ready, (name) => {
    let script = `\\pset format unaligned\n\\pset tuples_only on\n\\echo @@\n${SNAPSHOT}\n`;
    const texts = files.map((f) => readFileSync(join(dir, f), 'utf8'));
    texts.forEach((text, i) => {
      const alone = !corpus.singleTransaction || /\bCONCURRENTLY\b/i.test(text);
      script += `\\echo @@FILE ${i}\n\\warn @@FILE ${i}\n${alone ? text : `BEGIN;\n${text}\n;COMMIT;`}\n;\n\\echo @@\n${SNAPSHOT}\n`;
    });
    const r = docker(['exec', '-i', name, 'psql', '-U', 'postgres', '-q'], script);
    const snapshots = [...r.stdout.matchAll(/^@@\n(\{.*?\})\n(?=@@|$)/gms)].map((m) => JSON.parse(m[1]));
    if (snapshots.length !== files.length + 1) throw new Error(`${corpus.name}: ${snapshots.length} snapshots for ${files.length} files`);
    const errors = r.stderr.split(/^@@FILE \d+$/m).slice(1).map((e) => /ERROR: +(.*)/.exec(e)?.[1]);
    return texts.map((text, i) => ({ events: postgresEvents(snapshots[i], snapshots[i + 1], /\bCONCURRENTLY\b/i.test(text)), error: errors[i] }));
  });
}

async function replayMysql(corpus, dir, files) {
  return withContainer(`mysql:${VERSIONS.mysql}`, [...MYSQL.options, '--network', 'none'], MYSQL.server, MYSQL.ready, (name) => {
    const mysql = (sql) => {
      const r = docker(['exec', '-i', name, 'mysql', '-uroot', '-N', '--binary-mode', 'v'], sql);
      return r.status === 0 ? { out: r.stdout } : { error: /ERROR \d+.*/.exec(r.stderr)?.[0] ?? r.stderr };
    };
    return files.map((file) => {
      const existing = new Set(mysql('SHOW TABLES').out.trim().toLowerCase().split('\n'));
      const statements = readFileSync(join(dir, file), 'utf8').replace(/^\s*--.*$/gm, '').split(/;[ \t]*(?:--.*)?$/m).map((s) => s.trim()).filter(Boolean);
      const events = [];
      let error;
      let pending = '';
      // One connection for everything that does not need an answer of its own.
      const flush = () => {
        const r = pending ? mysql(pending) : {};
        error ??= r.error;
        pending = '';
      };
      for (const s of statements) {
        const alter = /^ALTER\s+TABLE\s+`?(\w+)`?/i.exec(s);
        const table = (alter ?? /^(?:CREATE|DROP)\s+(?:UNIQUE\s+)?INDEX\s+`?\w+`?\s+ON\s+`?(\w+)`?/i.exec(s))?.[1];
        const dropped = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?`?(\w+)`?/i.exec(s)?.[1];
        if (dropped && existing.has(dropped.toLowerCase())) events.push([dropped, 'table dropped']);
        if (!table || !existing.has(table.toLowerCase())) {
          pending += `${s};\n`;
          continue;
        }
        flush();
        const comma = alter ? ',' : '';
        const attempts = [...(alter ? [[`${s}, ALGORITHM=INSTANT`]] : []), [`${s}${comma} ALGORITHM=INPLACE${comma} LOCK=NONE`], [s, 'table copied or writes blocked']];
        let last;
        for (const [sql, event] of attempts) {
          last = mysql(sql);
          if (last.error) continue;
          if (event) events.push([table, event]);
          break;
        }
        error ??= last.error;
        if (!last.error && alter && /\bDROP\s+(?:COLUMN\s+)?(?!INDEX|KEY|PRIMARY|FOREIGN|CONSTRAINT|CHECK)`?\w+/i.test(s)) events.push([table, 'column dropped']);
      }
      flush();
      return { events, error };
    });
  });
}

const total = { files: 0, contradictions: 0, crashes: 0, changed: 0 };
const directoryOf = (corpus) => join(work, corpus.name.replace(/\W+/g, '-'));
async function check(corpus) {
  const dir = directoryOf(corpus);
  const files = readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.sql')).sort(corpus.order ?? natural);
  const lines = [];
  const current = lintAll(CLI, corpus, dir, files);
  total.files += files.length;
  if (current.error) {
    total.crashes++;
    console.log(`${corpus.name}: NOT CHECKED: ${current.error}`);
    return;
  }
  const verdicts = {};
  for (const f of files) {
    const verdict = current.results.get(f)?.verdict;
    if (!verdict) throw new Error(`${corpus.name}: ${f} is missing in the result`);
    verdicts[verdict] = (verdicts[verdict] ?? 0) + 1;
  }
  lines.push(`${files.length} migrations in ${current.seconds.toFixed(1)} s: ${JSON.stringify(verdicts)}`);
  if (flags.against) {
    const published = lintAll(resolve(flags.against), corpus, dir, files);
    const changed = files.filter((f) => JSON.stringify(published.results?.get(f)) !== JSON.stringify(current.results.get(f)));
    total.changed += changed.length;
    lines.push(published.error ? `The published version fails: ${published.error}` : `${changed.length} results differ from the published version`);
    for (const f of changed.slice(0, 20)) lines.push(`  CHANGED ${f}: ${published.results?.get(f)?.verdict} -> ${current.results.get(f).verdict}`);
  }
  const replayed = await (corpus.dialect === 'mysql' ? replayMysql : replayPostgres)(corpus, dir, files);
  let events = 0;
  replayed.forEach((r, i) => {
    const { verdict, diagnostics } = current.results.get(files[i]);
    for (const [table, what] of r.events) {
      events++;
      const known = diagnostics.some((d) => d.severity !== 'info' || d.ruleId === d.ruleId.toUpperCase() ? !d.table || d.table.split('.').pop().toLowerCase() === table.toLowerCase() : false);
      if (known && verdict !== 'safe') continue;
      total.contradictions++;
      lines.push(`  CONTRADICTION ${files[i]} (${verdict}): ${table}: ${what}`);
    }
  });
  const failed = replayed.filter((r) => r.error).length;
  lines.push(`${events} events on existing tables compared, ${failed} files with an error of the server`);
  for (const [i, r] of replayed.entries()) if (r.error) lines.push(`  server: ${files[i]}: ${r.error}`);
  console.log(lines.map((l) => `${corpus.name}: ${l}`).join('\n'));
}

try {
  // One failure must not leave the containers of the others behind.
  const corpora = CORPORA.filter((c) => positionals.length === 0 || positionals.some((p) => c.name.includes(p)));
  if (corpora.length === 0) throw new Error('No project has that name.');
  // First all downloads: the checks block the process, and a server does not wait that long.
  for (const corpus of corpora) {
    rmSync(directoryOf(corpus), { recursive: true, force: true });
    mkdirSync(directoryOf(corpus), { recursive: true });
    await extract(corpus, directoryOf(corpus));
  }
  const failures = (await Promise.allSettled(corpora.map(check))).filter((r) => r.status === 'rejected');
  for (const { reason } of failures) console.error(reason);
  total.crashes += failures.length;
} finally {
  if (!flags.keep) rmSync(work, { recursive: true, force: true });
}
console.log(JSON.stringify(total));
if (total.contradictions > 0 || total.crashes > 0) process.exitCode = 1;
