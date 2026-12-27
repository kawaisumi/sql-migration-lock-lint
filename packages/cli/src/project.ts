import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { MAX_INPUT_LENGTH, type Dialect } from 'sql-migration-lock-lint-core';
import { chooseSets, findMigrations, loadMigrations, selectMigrations, type LoadedMigration, type MigrationSet } from 'sql-migration-lock-lint-core/node';
import { repositoryRoot } from './config.js';
import { displayPath, UsageError } from './files.js';

export interface ProjectSet {
  set: MigrationSet;
  files: LoadedMigration[];
}

export interface ProjectInput {
  dialect: Dialect;
  sets: ProjectSet[];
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
  const { sets, skipped } = chooseSets(findMigrations(resolve(directory)), wanted, displayPath);
  const all = sets.flatMap((s) => s.files.map((f) => f.path));
  const changed = only === undefined ? undefined : changedFiles(only, new Set(all));
  const notes = [...skipped, ...(changed?.notes ?? [])];
  const chosen = sets.map((set) => {
    const files = selectMigrations(set.files, { ...(changed ? { paths: changed.migrations } : {}), ...(last !== undefined ? { last } : {}) });
    const count = files.filter((f) => !f.historyOnly).length;
    const which = count === set.files.length ? `${count}` : `${count} of ${set.files.length}`;
    notes.push(`${set.tool} for ${set.dialect === 'mysql' ? 'MySQL' : 'PostgreSQL'} in ${displayPath(set.directory)}: checking ${which} migration${set.files.length === 1 ? '' : 's'}`);
    return { set, files: loadMigrations(files, { fileBytes: MAX_INPUT_LENGTH * 4 }, displayPath) };
  });
  return { dialect: sets[0]!.dialect, sets: chosen.filter((s) => s.files.length > 0), notes };
}

function changedFiles(list: string, migrations: ReadonlySet<string>): { migrations: Set<string>; notes: string[] } {
  // "git diff -z" separates with NUL and never quotes.
  const names = (list.includes('\0') ? list.split('\0') : list.split(/\r?\n/)).filter((n) => n !== '');
  if (!list.includes('\0') && names.some((n) => n.startsWith('"'))) {
    throw new UsageError('The list for --only has quoted names, which git writes for special characters. Create it with: git diff -z --name-only');
  }
  const bases = [...new Set([process.cwd(), repositoryRoot()])].filter((b) => b !== undefined);
  const found = new Set<string>();
  const others: string[] = [];
  let exists = false;
  for (const name of names) {
    const candidates = bases.map((b) => resolve(b, name));
    const hits = candidates.filter((c) => migrations.has(c));
    for (const hit of hits) found.add(hit);
    exists ||= hits.length > 0 || candidates.some((c) => existsSync(c));
    if (hits.length === 0 && /\.sql$/i.test(name)) others.push(displayPath(resolve(name)));
  }
  // A list with other base paths would otherwise look like a change without migrations.
  if (names.length > 0 && !exists) throw new UsageError('None of the files that --only lists exists. Write the paths as git does: relative to the repository, and without deleted files (--diff-filter=d).');
  const notes = others.length === 0 ? [] : [`Not checked, because Prisma and Drizzle do not run them: ${others.slice(0, 10).join(', ')}${others.length > 10 ? ', ...' : ''}`];
  return { migrations: found, notes };
}
