import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { MAX_INPUT_LENGTH, type Dialect } from 'sql-migration-lock-lint-core';
import { ANY_TOOL, applicableRuns, chooseSets, findMigrations, LintFailure, loadMigrations, runsOf, selectMigrations, type LoadedMigration, type MigrationSet, type ProjectScan, type RunBy, type TransactionSetting } from 'sql-migration-lock-lint-core/node';
import { repositoryRoot } from './config.js';
import { displayPath, UsageError } from './files.js';

export interface ProjectSet {
  set: MigrationSet;
  files: LoadedMigration[];
}

export interface ProjectInput {
  dialect: Dialect;
  sets: ProjectSet[];
  /** Changed files that look like migrations and that nobody can place. */
  unknown: string[];
  /** For stderr: what was found, and what is left out. */
  notes: string[];
}

export interface Selection {
  /** Output of git diff --name-only. */
  only?: string;
  last?: number;
}

/** Finds the migrations of Prisma and Drizzle in a directory and reads them. */
export function readProject(directory: string, wanted: Dialect | undefined, { only, last }: Selection): ProjectInput {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(directory).isDirectory();
  } catch {
    throw new UsageError(`Cannot open ${displayPath(directory)}. "lock-lint --help" lists the commands.`);
  }
  if (!isDirectory) throw new UsageError(`${displayPath(directory)} is not a directory. For single files use: lock-lint lint <file> --dialect <name>`);
  const scan = findMigrations(resolve(directory));
  const { sets, skipped } = chooseSets(scan, wanted, displayPath);
  const changed = only === undefined ? undefined : changedFiles(only, realPath(resolve(directory)), pathsOf(sets), pathsOf(scan.sets));
  const notes = [...skipped, ...(changed?.notes ?? [])];
  const chosen = sets.map((set) => {
    const files = selectMigrations(set.files, { ...(changed ? { paths: changed.migrations } : {}), ...(last !== undefined ? { last } : {}) });
    const count = files.filter((f) => !f.historyOnly).length;
    const which = count === set.files.length ? `${count}` : `${count} of ${set.files.length}`;
    notes.push(`${set.tool} for ${set.dialect === 'mysql' ? 'MySQL' : 'PostgreSQL'} in ${displayPath(set.directory)}: checking ${which} migration${set.files.length === 1 ? '' : 's'}`);
    return { set, files: loadMigrations(files, { fileBytes: MAX_INPUT_LENGTH * 4 }, displayPath) };
  });
  return { dialect: sets[0]!.dialect, sets: chosen.filter((s) => s.files.length > 0), unknown: changed?.unknown ?? [], notes };
}

/**
 * How the project runs the files that the lint command got (undefined: stdin).
 * The same SQL must not get another answer there than from the check command.
 */
export function projectRuns(dialect: Dialect, files: (string | undefined)[], setting: TransactionSetting): { runs: RunBy[][]; note?: string } {
  if (setting === 'call') return { runs: files.map(() => []) };
  const scans = new Map<string, ProjectScan>();
  const scanOf = (root: string): ProjectScan => {
    const scan = scans.get(root) ?? findMigrations(root);
    scans.set(root, scan);
    return scan;
  };
  try {
    const base = realPath(process.cwd());
    const runs = files.map((file) => {
      const path = file === undefined ? undefined : realPath(resolve(file));
      const root = repositoryRoot(path === undefined ? base : dirname(path));
      // Without a repository: the directory of the migrations, which is above that of a file.
      const roots = path === undefined || path.startsWith(`${base}${sep}`) ? [base, ...(root ? [root] : [])] : [root ?? dirname(dirname(path))];
      for (const r of roots) {
        const found = runsOf(scanOf(r), dialect, path);
        // A tool for another database says nothing about this SQL, so the search goes on.
        if (found.length > 0) return applicableRuns(found, setting);
      }
      return [];
    });
    const tools = [...new Set(runs.flatMap((r) => r.map((x) => x.tool)))];
    if (tools.length === 0 || dialect !== 'postgres') return { runs };
    return { runs, note: `The project uses ${tools.join(' and ')}, so the SQL is checked as ${tools.length > 1 ? 'they run' : 'it runs'} it. For SQL that is run by hand, add --no-single-transaction.` };
  } catch (e) {
    if (!(e instanceof LintFailure)) throw e;
    if (dialect !== 'postgres') return { runs: files.map(() => []) };
    const note = `The search for Prisma and Drizzle failed, so the SQL is checked as if either could run it. ${e.message} For SQL that is run by hand, add --no-single-transaction.`;
    return { runs: files.map(() => applicableRuns([...ANY_TOOL], setting)), note };
  }
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Every file of the sets, by its own path and by the one behind any links. */
function pathsOf(sets: MigrationSet[]): Map<string, string> {
  const paths = new Set(sets.flatMap((s) => s.files.flatMap((f) => (f.journal ? [f.path, f.journal.path] : [f.path]))));
  return new Map([...paths].flatMap((p) => [[realPath(p), p] as const, [p, p] as const]));
}

function changedFiles(list: string, root: string, migrations: ReadonlyMap<string, string>, known: ReadonlyMap<string, string>): { migrations: Set<string>; unknown: string[]; notes: string[] } {
  // "git diff -z" separates with NUL and never quotes.
  const names = (list.includes('\0') ? list.split('\0') : list.split(/\r?\n/)).filter((n) => n !== '');
  if (!list.includes('\0') && names.some((n) => n.startsWith('"'))) {
    throw new UsageError('The list for --only has quoted names, which git writes for special characters. Create it with: git diff -z --name-only');
  }
  const bases = [...new Set([process.cwd(), repositoryRoot()])].filter((b) => b !== undefined);
  const found = new Set<string>();
  const unknown = new Set<string>();
  const others = new Set<string>();
  let exists = false;
  for (const name of names) {
    const candidates = bases.map((b) => resolve(b, name)).flatMap((c) => [c, realPath(c)]);
    const hits = candidates.flatMap((c) => migrations.get(c) ?? []);
    for (const hit of hits) found.add(hit);
    const real = candidates.filter((c) => existsSync(c));
    exists ||= hits.length > 0 || real.length > 0;
    if (hits.length > 0 || real.some((c) => known.has(c))) continue;
    // In a directory that is not searched, for example. It must not look like a change without migrations.
    const migration = real.find((c) => c.startsWith(`${root}${sep}`) && looksGenerated(c));
    if (migration !== undefined) unknown.add(displayPath(migration));
    else if (/\.sql$/i.test(name)) others.add(displayPath(resolve(name)));
  }
  // A list with other base paths would otherwise look like a change without migrations.
  if (names.length > 0 && !exists) throw new UsageError('None of the files that --only lists exists. Write the paths as git does: relative to the repository, and without deleted files (--diff-filter=d).');
  const shown = [...others];
  const notes = shown.length === 0 ? [] : [`Not checked, because no Prisma or Drizzle migration of ${displayPath(root)} is there: ${shown.slice(0, 10).join(', ')}${shown.length > 10 ? ', ...' : ''}`];
  return { migrations: found, unknown: [...unknown], notes };
}

function looksGenerated(path: string): boolean {
  return /^(?:migration\.sql|ops\.json)$/.test(basename(path)) || (path.endsWith('.sql') && existsSync(join(dirname(path), 'meta', '_journal.json')));
}
