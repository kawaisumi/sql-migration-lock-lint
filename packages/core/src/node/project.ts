import { closeSync, constants, openSync, readdirSync, readSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { notChecked } from '../engine.js';
import type { SourceFile } from '../run.js';
import type { Diagnostic, Dialect, LintResult, Runner } from '../types.js';
import { readSqlText } from './files.js';
import { LintFailure, type EngineHost, type LintRequest } from './host.js';

/**
 * Finds the migrations of Prisma and Drizzle by the files that these tools
 * generate. Configuration files of a project are code, so they are neither run
 * nor interpreted: a repository that is only being checked must not get to
 * execute anything.
 */

export type MigrationTool = 'Prisma' | 'Drizzle';

export interface MigrationFile {
  path: string;
  /** ops: the ops.json of Prisma 8, which holds the SQL as JSON strings. */
  kind: 'sql' | 'ops';
  /** Why the file cannot be read, for example because it is a link or missing. */
  problem?: string;
  /** The tool cannot run at all, so this is reported whatever was asked for. */
  broken?: true;
  /** Drizzle up to 0.x: the entry that makes it run. */
  journal?: { path: string; when: number };
}

export interface MigrationSet {
  tool: MigrationTool;
  directory: string;
  /** Undefined when no generated file names it. */
  dialect?: Dialect;
  /** A database that this linter does not support, in words that are safe to show. */
  unsupported?: string;
  runner: Runner;
  /** In the order in which the tool runs them. */
  files: MigrationFile[];
}

export interface ProjectScan {
  sets: MigrationSet[];
  /** Tools whose schema or configuration is there. Their migrations may be missing. */
  traces: Set<MigrationTool>;
  /** Directories that nobody looked into, because they are links or cannot be read. */
  unseen: { path: string; why: 'link' | 'unreadable' | 'skipped' }[];
  /** .sql files in or below the directory of a set that belong to no set. */
  strays: string[];
}

/** Copies and foreign code. Directories that start with a dot are skipped as well. */
const SKIPPED = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor']);
export const SKIPPED_NOTE = 'Hidden directories, node_modules, dist, build, coverage and vendor are not searched.';
const MAX_ENTRIES = 200_000;
/** For one file, and for all that the search reads. The time limit of the worker does not cover the search. */
const MAX_JSON_BYTES = 4_000_000;
const MAX_TOTAL_JSON_BYTES = 40_000_000;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const LINK = 'Symbolic links are not followed.';

const DIALECTS: Record<string, Dialect> = { postgresql: 'postgres', postgres: 'postgres', mysql: 'mysql' };
const KNOWN_UNSUPPORTED = new Set(['sqlite', 'sqlserver', 'mssql', 'cockroachdb', 'cockroach', 'mongodb', 'mongo', 'turso', 'singlestore', 'gel']);

type Database = Pick<MigrationSet, 'dialect' | 'unsupported'>;

function database(name: unknown): Database {
  if (typeof name !== 'string') return {};
  const dialect = Object.hasOwn(DIALECTS, name) ? DIALECTS[name] : undefined;
  if (dialect) return { dialect };
  return { unsupported: KNOWN_UNSUPPORTED.has(name) ? name : 'another database' };
}

const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

class Scanner {
  private seen = 0;
  private jsonBytes = 0;
  constructor(private readonly maxEntries: number) {}

  /** Undefined when the directory cannot be read. */
  list(directory: string): Dirent[] | undefined {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return undefined;
    }
    this.seen += entries.length;
    if (this.seen > this.maxEntries) throw new LintFailure(`The directory holds more than ${this.maxEntries} files. Check a part of it.`);
    return entries.sort(byName);
  }

  json(path: string): unknown {
    const text = readSqlText(path, MAX_JSON_BYTES, NO_FOLLOW);
    this.jsonBytes += text.length;
    if (this.jsonBytes > MAX_TOTAL_JSON_BYTES) throw new LintFailure('The migrations hold too much JSON to search. Check a part of the project.');
    try {
      return JSON.parse(text);
    } catch {
      // The JSON error message quotes the file.
      throw new LintFailure(`${/^[\w.]+$/.exec(basename(path))?.[0] ?? 'A file'} of a migration is not valid JSON. The project was not checked.`);
    }
  }

  tryJson(path: string): unknown {
    try {
      return this.json(path);
    } catch {
      return undefined;
    }
  }
}

export function findMigrations(root: string, maxEntries = MAX_ENTRIES): ProjectScan {
  const scanner = new Scanner(maxEntries);
  const scan: ProjectScan = { sets: [], traces: new Set(), unseen: [], strays: [] };
  const sqlFiles: string[] = [];
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    const entries = scanner.list(dir);
    if (!entries) {
      if (dir === root) throw new LintFailure('The directory cannot be read.');
      scan.unseen.push({ path: dir, why: 'unreadable' });
      continue;
    }
    for (const e of entries) {
      if (/^prisma\.config\.\w+$|\.prisma$/.test(e.name)) scan.traces.add('Prisma');
      if (/^drizzle[\w.-]*\.config\.\w+$/.test(e.name)) scan.traces.add('Drizzle');
    }
    const sets = recognize(dir, entries, scanner);
    scan.sets.push(...sets);
    for (const e of entries) if (/\.sql$/i.test(e.name) && !e.isDirectory()) sqlFiles.push(join(dir, e.name));
    // The search goes on below a set, or a stray file further up would hide the real migrations.
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.name.startsWith('.') || SKIPPED.has(e.name)) {
        // Elsewhere that is documented. Among migrations somebody may expect it to be read.
        if (sets.length > 0 && e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') scan.unseen.push({ path, why: 'skipped' });
        continue;
      }
      if (e.isDirectory()) pending.push(path);
      else if (e.isSymbolicLink() && !sets.some((s) => s.files.some((f) => f.path === path)) && leadsAway(path, root)) scan.unseen.push({ path, why: 'link' });
    }
  }
  scan.sets.sort((a, b) => (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0));
  const known = new Set(scan.sets.flatMap((s) => s.files.map((f) => f.path)));
  const directories = new Set(scan.sets.map((s) => s.directory));
  scan.strays = sqlFiles.filter((path) => !known.has(path) && isBelow(path, directories)).sort();
  return scan;
}

function isBelow(path: string, directories: ReadonlySet<string>): boolean {
  for (let dir = dirname(path), last = path; dir !== last; last = dir, dir = dirname(dir)) if (directories.has(dir)) return true;
  return false;
}

/** A link to a directory that the search does not reach on its own path. */
function leadsAway(link: string, root: string): boolean {
  try {
    if (!statSync(link).isDirectory()) return false;
    const inside = relative(realpathSync(root), realpathSync(link)).split(sep);
    return inside[0] === '..' || inside.some((part) => part.startsWith('.') || SKIPPED.has(part));
  } catch {
    return false;
  }
}

/**
 * All sets that fit. Two tools can share a directory, for example after a move from
 * one to the other, and the files of the second must not disappear.
 */
function recognize(directory: string, entries: Dirent[], scanner: Scanner): MigrationSet[] {
  const sets: MigrationSet[] = [];
  const has = (name: string): boolean => entries.some((e) => e.name === name && !e.isDirectory());
  const locked = has('migration_lock.toml');
  const ops = new Set<string>();
  const opsOnly = new Set<string>();
  let snapshot: string | undefined;
  let timestamped = 0;
  for (const folder of entries) {
    // Every tool names its folders so. Without this check the whole project would be listed twice.
    if (!folder.isDirectory() || !/^\d+(?:T\d+)?_/.test(folder.name)) continue;
    const names = new Set(scanner.list(join(directory, folder.name))?.map((e) => e.name));
    if (names.has('migration.sql')) {
      timestamped++;
      if (names.has('snapshot.json')) snapshot ??= folder.name;
    }
    if (names.has('ops.json') && names.has('migration.json')) {
      ops.add(folder.name);
      // With a migration.sql next to it, the folder is one of the other tools as well.
      if (!names.has('migration.sql')) opsOnly.add(folder.name);
    }
  }
  const plain = entries.filter((e) => !opsOnly.has(e.name));

  if (locked) {
    const lock = readSqlText(join(directory, 'migration_lock.toml'), 100_000, NO_FOLLOW);
    const providers = new Set([...lock.matchAll(/^[ \t]*provider[ \t]*=[ \t]*["']([^"'\r\n]*)["']/gm)].map((m) => m[1]));
    // More than one means that a part of the file only looks like the setting.
    sets.push({ tool: 'Prisma', directory, ...database(providers.size === 1 ? [...providers][0] : undefined), runner: 'prisma', files: inFolders(directory, plain, scanner, 'migration.sql') });
  }
  if (entries.some((e) => e.name === 'meta' && e.isDirectory()) && scanner.list(join(directory, 'meta'))?.some((e) => e.name === '_journal.json')) {
    const journal = scanner.json(join(directory, 'meta', '_journal.json'));
    sets.push({ tool: 'Drizzle', directory, ...database(field(journal, 'dialect')), runner: 'drizzle', files: fromJournal(directory, entries, journal) });
  }
  if (snapshot !== undefined) {
    const files = inFolders(directory, plain, scanner, 'migration.sql');
    sets.push({ tool: 'Drizzle', directory, ...database(snapshotDialect(join(directory, snapshot, 'snapshot.json'))), runner: 'drizzle', files });
  }
  if (ops.size > 0) {
    // Next to another tool, a folder without ops.json is one of that tool.
    const folders = locked || timestamped > 0 ? entries.filter((e) => ops.has(e.name)) : entries;
    const files = chained(inFolders(directory, folders, scanner, 'ops.json', 'ops'), scanner);
    sets.push({ tool: 'Prisma', directory, ...opsDatabase(files, scanner), runner: 'prisma-8', files });
  }
  // The lock file is easy to leave out of a repository. The database is then not known.
  if (!locked && snapshot === undefined && timestamped > 0) sets.push({ tool: 'Prisma', directory, runner: 'prisma', files: inFolders(directory, plain, scanner, 'migration.sql') });
  return sets;
}

/** One folder per migration, each with a file of the given name. */
function inFolders(directory: string, entries: Dirent[], scanner: Scanner, name: string, kind: MigrationFile['kind'] = 'sql'): MigrationFile[] {
  return entries.flatMap((folder): MigrationFile[] => {
    const path = join(directory, folder.name, name);
    if (folder.isSymbolicLink()) return [{ path: join(directory, folder.name), kind, problem: LINK }];
    if (!folder.isDirectory()) return [];
    const inside = scanner.list(join(directory, folder.name));
    if (!inside) return /^\d+(?:T\d+)?_/.test(folder.name) ? [{ path, kind, problem: 'The folder cannot be read.', broken: true }] : [];
    const file = inside.find((e) => e.name === name);
    if (file) return [{ path, kind, ...(file.isFile() ? {} : { problem: file.isSymbolicLink() ? LINK : 'It is not a regular file.' }) }];
    // A folder that belongs to the tool but has lost its SQL.
    const isMigration = /^\d+(?:T\d+)?_/.test(folder.name) && inside.length > 0;
    return isMigration ? [{ path, kind, problem: 'The folder of this migration has no such file.', broken: true }] : [];
  });
}

/** Read from the start of the file, because a snapshot of a large schema is large as well. */
function snapshotDialect(path: string): string | undefined {
  const head = Buffer.alloc(4096);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | NO_FOLLOW);
  } catch {
    return undefined;
  }
  try {
    const text = head.toString('utf8', 0, readSync(fd, head, 0, head.length, 0));
    return /^\s*\{\s*(?:"\w+"\s*:\s*"[^"\\]*"\s*,\s*)*?"dialect"\s*:\s*"([^"\\]*)"/.exec(text)?.[1];
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function fromJournal(directory: string, entries: Dirent[], journal: unknown): MigrationFile[] {
  const sql = new Map(entries.filter((e) => e.name.endsWith('.sql') && !e.isDirectory()).map((e) => [e.name, e]));
  const file = (e: Dirent): MigrationFile => ({ path: join(directory, e.name), kind: 'sql', ...(e.isFile() ? {} : { problem: LINK }) });
  const journalPath = join(directory, 'meta', '_journal.json');
  const listed = field(journal, 'entries');
  if (!Array.isArray(listed)) return [{ path: journalPath, kind: 'sql', problem: 'The journal of Drizzle has an unknown format.', broken: true }, ...[...sql.values()].map(file)];
  const files: MigrationFile[] = [];
  let missing = false;
  for (const entry of listed) {
    // The tag is only compared with names that are there. It never becomes a path.
    const tag = field(entry, 'tag');
    const found = typeof tag === 'string' ? sql.get(`${tag}.sql`) : undefined;
    if (found) {
      const when = field(entry, 'when');
      files.push({ ...file(found), journal: { path: journalPath, when: typeof when === 'number' ? when : Number.POSITIVE_INFINITY } });
      sql.delete(found.name);
    } else missing = true;
  }
  if (missing) files.push({ path: journalPath, kind: 'sql', problem: 'The journal of Drizzle names a migration whose .sql file is missing.', broken: true });
  // Drizzle does not run these, but somebody may do it by hand, or have forgotten the entry.
  return [...files, ...[...sql.values()].map(file)];
}

function opsDatabase(files: MigrationFile[], scanner: Scanner): Database {
  for (const f of files) {
    if (f.problem !== undefined) continue;
    const ops = scanner.tryJson(f.path);
    const id = Array.isArray(ops) ? field(field(ops[0], 'target'), 'id') : undefined;
    if (id !== undefined) return database(id);
  }
  // Only placeholders so far. PostgreSQL is the one SQL database of Prisma 8.
  return { dialect: 'postgres' };
}

/** Prisma 8 runs its migrations along the chain of from and to. Two names with the same minute say nothing. */
function chained(files: MigrationFile[], scanner: Scanner): MigrationFile[] {
  const links = files.map((file) => {
    const meta = file.problem === undefined ? scanner.tryJson(join(file.path, '..', 'migration.json')) : undefined;
    return { file, from: field(meta, 'from'), to: field(meta, 'to') };
  });
  const reached = new Set<unknown>([null, undefined]);
  const out: MigrationFile[] = [];
  while (links.length > 0) {
    const next = Math.max(0, links.findIndex((l) => reached.has(l.from)));
    const [link] = links.splice(next, 1);
    reached.add(link!.to);
    out.push(link!.file);
  }
  return out;
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined;
}

export interface LoadedMigration extends SourceFile {
  /** Line of the file for each line of sql, when the two differ. */
  lines?: number[];
  /** Parts of the file that nobody checked. */
  problems: string[];
}

export interface LoadLimits {
  fileBytes: number;
  totalBytes?: number;
}

export interface Selected extends MigrationFile {
  /** Only read for what it says about the schema. */
  historyOnly: boolean;
}

/** Leaves out what comes after the last file that is reported. */
export function selectMigrations(files: MigrationFile[], { paths, last }: { paths?: ReadonlySet<string>; last?: number }): Selected[] {
  const changed = paths;
  if (changed && files.some((f) => f.journal !== undefined && changed.has(f.journal.path))) {
    // Drizzle runs what is newer than the last migration that it ran, and the change of the journal can be a new entry for an old file.
    const times = files.filter((f) => changed.has(f.path)).map((f) => f.journal?.when ?? Number.POSITIVE_INFINITY);
    const since = times.length === 0 ? Number.NEGATIVE_INFINITY : Math.min(...times);
    const last = files.reduce((n, f, i) => (changed.has(f.path) ? i : n), -1);
    paths = new Set([...changed, ...files.filter((f, i) => f.journal !== undefined && (f.journal.when >= since || i > last)).map((f) => f.path)]);
  }
  const selected = files.map((f, i) => {
    const wanted = paths ? paths.has(f.path) : last === undefined || i >= files.length - last;
    return { ...f, historyOnly: !wanted && f.broken !== true };
  });
  while (selected.at(-1)?.historyOnly) selected.pop();
  return selected;
}

/** Reads the files of a set. show makes a path fit for messages and reports. */
export function loadMigrations(files: Selected[], limits: LoadLimits, show: (path: string) => string): LoadedMigration[] {
  let total = 0;
  return files.map((file) => {
    const name = show(file.path);
    // The name of a migration is free text here: "tear_down" does not undo anything.
    const base = { name, isDown: false, historyOnly: file.historyOnly };
    if (file.problem !== undefined) return { ...base, sql: '', problems: [file.problem] };
    let text: string;
    try {
      text = readSqlText(file.path, limits.fileBytes, NO_FOLLOW);
    } catch (e) {
      throw e instanceof LintFailure ? new LintFailure(`Cannot read ${name}. ${e.message}`) : e;
    }
    total += text.length;
    if (limits.totalBytes !== undefined && total > limits.totalBytes) throw new LintFailure(`The migrations hold more than ${limits.totalBytes / 1_000_000} MB. Use the CLI for them.`);
    return file.kind === 'sql' ? { ...base, sql: text, problems: [] } : { ...base, ...sqlOfOps(text) };
  });
}

const OPERATION_KEYS = new Set(['id', 'label', 'summary', 'operationClass', 'invariantId', 'target', 'meta', 'precheck', 'execute', 'postcheck']);
const STEP_KEYS = new Set(['description', 'sql', 'params', 'expectation', 'meta']);
/** Something that this linter has not seen could hold SQL as well. */
const hasMore = (value: unknown, known: ReadonlySet<string>): boolean => typeof value === 'object' && value !== null && Object.keys(value).some((k) => !known.has(k));
const UNKNOWN_FORMAT = 'ops.json has a format that this version of the linter does not know.';

/** Everything that Prisma 8 runs, in its order: the checks before a step, the step, and the checks after it. */
export function sqlOfOps(text: string): { sql: string; lines: number[]; problems: string[] } {
  const nothing = (problem: string): { sql: string; lines: number[]; problems: string[] } => ({ sql: '', lines: [], problems: [problem] });
  let ops: unknown;
  try {
    ops = JSON.parse(text);
  } catch {
    return nothing('ops.json is not valid JSON.');
  }
  if (!Array.isArray(ops)) return nothing(UNKNOWN_FORMAT);
  if (ops.length === 0) return nothing('ops.json holds no operations. Prisma leaves it empty while migration.ts has a placeholder to fill in.');
  const problems = new Set<string>();
  const parts: string[] = [];
  const lines: number[] = [];
  let at = 0;
  let line = 1;
  let lost = false;
  /** Moves on to where the string stands in the file. Gives up after a miss, because a search to the end each time would take minutes. */
  const find = (value: string): number => {
    const found = lost ? -1 : text.indexOf(JSON.stringify(value), at);
    lost = found < 0;
    if (found >= 0) {
      for (let i = text.indexOf('\n', at); i >= 0 && i < found; i = text.indexOf('\n', i + 1)) line++;
      at = found + 1;
    }
    return line;
  };
  for (const op of ops) {
    const target = field(field(op, 'target'), 'id');
    const phases = ['precheck', 'execute', 'postcheck'].map((name) => field(op, name));
    // An empty list is fine: some operations only check something.
    if (target !== 'postgres' || !phases.every(Array.isArray) || hasMore(op, OPERATION_KEYS)) {
      problems.add(UNKNOWN_FORMAT);
      continue;
    }
    for (const step of phases.flat()) {
      const sql = field(step, 'sql');
      if (hasMore(step, STEP_KEYS)) problems.add(UNKNOWN_FORMAT);
      if (typeof sql !== 'string') {
        problems.add(UNKNOWN_FORMAT);
        continue;
      }
      const start = find(sql);
      // On a line of its own, so that a comment at the end does not hide it.
      const part = `${sql}\n;`;
      parts.push(part);
      for (let i = part.split('\n').length; i > 0; i--) lines.push(start);
    }
  }
  return { sql: parts.join('\n'), lines, problems: [...problems] };
}

/** Puts the findings where they belong in the file, and adds what was not checked. */
export function finishResult(result: LintResult, { lines, problems }: LoadedMigration): LintResult {
  const line = (n: number): number => lines?.[n - 1] ?? 1;
  const moved = lines
    ? result.diagnostics.map((d): Diagnostic => {
        const also = d.alsoLines && [...new Set(d.alsoLines.map(line))].filter((n) => n !== line(d.line));
        const { alsoLines: _, ...rest } = d;
        return { ...rest, line: line(d.line), column: 1, endLine: line(d.line), endColumn: 1, ...(also && also.length > 0 ? { alsoLines: also } : {}) };
      })
    : result.diagnostics;
  return {
    ...result,
    ...(problems.length > 0 ? { verdict: 'unsafe' as const } : {}),
    diagnostics: [...problems.map(notChecked), ...moved],
    ignored: lines ? result.ignored.map((i) => ({ ...i, line: line(i.line) })) : result.ignored,
  };
}

/** A tool of the project that runs SQL in a way of its own. */
export interface RunBy {
  tool: MigrationTool;
  runner: Runner;
  /** The file is no migration of the tool, so it only may be the one that runs it. */
  assumed?: true;
}

/** When the search failed, nobody knows which tool there is, so both count. */
export const ANY_TOOL: readonly RunBy[] = [
  { tool: 'Prisma', runner: 'prisma', assumed: true },
  { tool: 'Drizzle', runner: 'drizzle', assumed: true },
];

/**
 * How the project runs SQL that is not checked as one of its migrations. A file
 * of a recognized set is run by the tool of that set. For anything else, each tool
 * of the project may be the one, so all of them count.
 */
export function runsOf(scan: ProjectScan, dialect: Dialect, path?: string): RunBy[] {
  const sets = scan.sets.filter((s) => s.unsupported === undefined && (s.dialect ?? dialect) === dialect);
  const own = path === undefined ? [] : sets.filter((s) => s.files.some((f) => f.path === path));
  const byRunner = (from: MigrationSet[], assumed: boolean): RunBy[] => [
    ...new Map(from.map((s) => [s.runner, { tool: s.tool, runner: s.runner, ...(assumed ? { assumed: true as const } : {}) }])).values(),
  ];
  if (own.length > 0) return byRunner(own, false);
  // MySQL commits after each DDL statement, whoever sends it.
  return dialect === 'postgres' ? byRunner(sets, true) : [];
}

/** What the caller said about transactions, or a configuration that is meant for the whole project. */
export type TransactionSetting = 'call' | 'configuration' | undefined;

/** The configuration does not change how a tool runs its own migrations. What the call says wins over everything. */
export function applicableRuns(runs: RunBy[], setting: TransactionSetting): RunBy[] {
  if (setting === undefined) return runs;
  return setting === 'call' ? [] : runs.filter((r) => !r.assumed);
}

const RANK: Record<LintResult['verdict'], number> = { safe: 0, acknowledged: 1, unchecked: 2, unsafe: 3 };

/** Checks files once for each way to run them, and keeps the worst answer for each one. runs: for each file that is reported. */
export async function lintAsRun(engine: Pick<EngineHost, 'lint'>, request: LintRequest, runs: RunBy[][]): Promise<LintResult[]> {
  const linted = new Map<string, LintResult[]>();
  const key = (r: RunBy | undefined): string => (r ? `${r.runner} ${r.assumed ?? false}` : '');
  const { singleTransaction: _, ...options } = request.options;
  for (const run of runs.flatMap((r) => (r.length > 0 ? r : [undefined]))) {
    if (linted.has(key(run))) continue;
    linted.set(key(run), await engine.lint(run ? { ...request, options: { ...options, runner: run.runner, runnerAssumed: run.assumed ?? false } } : request));
  }
  return runs.map((own, i) => {
    const results = (own.length > 0 ? own : [undefined]).map((r) => linted.get(key(r))![i]!);
    return results.reduce((a, b) => (RANK[b.verdict] > RANK[a.verdict] ? b : a));
  });
}

const MAX_NOTES = 10;
const WHY = { link: 'symbolic links are not followed', unreadable: 'it cannot be read', skipped: 'directories with such a name are left out' } as const;

export interface Choice {
  sets: (MigrationSet & { dialect: Dialect })[];
  /** What was found but is left out, in words for the user. */
  skipped: string[];
}

/** Decides which sets are checked. Fails when that is none, because an empty check would look like a clean one. */
export function chooseSets({ sets, traces, unseen, strays }: ProjectScan, wanted: Dialect | undefined, show: (path: string) => string): Choice {
  const found = sets.filter((s) => s.files.length > 0);
  const missed = [
    ...unseen.slice(0, MAX_NOTES).map((u) => `${show(u.path)} was not searched: ${WHY[u.why]}.`),
    ...(unseen.length > MAX_NOTES ? [`${unseen.length - MAX_NOTES} more directories were not searched.`] : []),
    ...(strays.length > 0
      ? [`Not checked, because no tool runs them although they are among the migrations: ${strays.slice(0, MAX_NOTES).map((p) => show(p)).join(', ')}${strays.length > MAX_NOTES ? ` and ${strays.length - MAX_NOTES} more` : ''}.`]
      : []),
  ];
  if (found.length === 0) {
    const tool = [...traces][0];
    const create = { Prisma: 'Create them with "prisma migrate dev --create-only" ("prisma db push" writes none).', Drizzle: 'Create them with "drizzle-kit generate" ("drizzle-kit push" writes none).' };
    throw new LintFailure(
      (tool || sets.length > 0
        ? `Found ${tool ?? sets[0]!.tool}, but no migrations. ${create[tool ?? sets[0]!.tool]}`
        : `No migrations of Prisma or Drizzle found. ${SKIPPED_NOTE} For other .sql files use the lint command.`) + missed.map((m) => ` ${m}`).join(''),
    );
  }
  const skipped: string[] = [...missed];
  const usable: Choice['sets'] = [];
  for (const set of found) {
    const what = `${set.tool} in ${show(set.directory)}`;
    const dialect = set.dialect ?? (set.unsupported === undefined ? wanted : undefined);
    if (set.unsupported !== undefined) skipped.push(`${what} is for ${set.unsupported}, which is not supported.`);
    else if (dialect === undefined) throw new LintFailure(`${what} does not say for which database it is. Set the dialect to mysql or postgres.`);
    else if (wanted !== undefined && dialect !== wanted) skipped.push(`${what} is for ${dialect}, not for ${wanted}.`);
    else usable.push({ ...set, dialect });
  }
  if (usable.length === 0) throw new LintFailure(`${skipped.join(' ')} Nothing was checked.`);
  if (new Set(usable.map((s) => s.dialect)).size > 1) {
    throw new LintFailure('The project has migrations for MySQL and for PostgreSQL. Set the dialect, or pass the directory of one of them.');
  }
  return { sets: usable, skipped };
}
