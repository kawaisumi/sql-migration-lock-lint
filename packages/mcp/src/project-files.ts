import { constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Dialect } from 'sql-migration-lock-lint-core';
import {
  ANY_TOOL,
  chooseSets,
  CONFIG_NAME,
  findMigrations,
  LintFailure,
  loadMigrations,
  MAX_CONFIG_BYTES,
  parseConfig,
  readSqlText,
  runsOf,
  selectMigrations,
  walkSqlFiles,
  type Config,
  type LoadedMigration,
  type MigrationSet,
  type ProjectScan,
  type RunBy,
} from 'sql-migration-lock-lint-core/node';

export const MAX_FILE_BYTES = 2_000_000;
const MAX_TOTAL_BYTES = 10_000_000;
const MAX_FILES = 2_000;

export interface ProjectFile {
  name: string;
  sql: string;
}

export interface ProjectSql {
  /** False when path was a single file. */
  isDirectory: boolean;
  files: ProjectFile[];
  /** Links that were not followed. */
  links: string[];
}

export interface GeneratedMigrations {
  dialect: Dialect;
  sets: { set: MigrationSet; directory: string; files: LoadedMigration[] }[];
  /** What was found but not checked. */
  skipped: string[];
}

/**
 * Reads .sql files inside the project root. The path comes from a model and
 * may be steered by text the model has read, so nothing outside the root is
 * reachable, neither with ".." nor through a symbolic link. Errors do not say
 * whether a file outside the root exists.
 */
export class Project {
  private readonly base: string;

  constructor(root: string) {
    this.base = realpathSync(root);
  }

  /** .locklintrc.json next to the project. Only this one: a path from a model must not choose the rules. */
  config(): Config | undefined {
    const path = join(this.base, CONFIG_NAME);
    try {
      lstatSync(path);
    } catch {
      return undefined;
    }
    let text: string;
    try {
      text = readSqlText(path, MAX_CONFIG_BYTES, constants.O_NOFOLLOW ?? 0);
    } catch (e) {
      throw e instanceof LintFailure ? new LintFailure(`Cannot read ${CONFIG_NAME}. ${e.message}`) : e;
    }
    return parseConfig(text, CONFIG_NAME);
  }

  /** The database that the generated migrations are for, if all of them agree. */
  detectDialect(): Dialect | undefined {
    const dialects = new Set(this.scan()?.sets.flatMap((s) => (s.dialect ? [s.dialect] : [])));
    return dialects.size === 1 ? [...dialects][0] : undefined;
  }

  /** The tools of the project that run SQL in a transaction of their own. name: of a file, as in the results. */
  runsOf(dialect: Dialect, names: (string | undefined)[]): { runs: RunBy[][]; failure?: string } {
    let scan: ProjectScan;
    try {
      scan = findMigrations(this.base);
    } catch (e) {
      if (!(e instanceof LintFailure)) throw e;
      return { runs: names.map(() => (dialect === 'postgres' ? [...ANY_TOOL] : [])), failure: e.message };
    }
    return { runs: names.map((name) => runsOf(scan, dialect, name === undefined ? undefined : join(this.base, name))) };
  }

  /** The migrations of Prisma and Drizzle in the project, or those of them that path covers. Undefined when it covers none. */
  readGenerated(path: string | undefined, wanted: Dialect | undefined, last: number | undefined): GeneratedMigrations | undefined {
    let scan: ProjectScan;
    let paths: Set<string> | undefined;
    if (path === undefined) scan = findMigrations(this.base);
    else {
      const real = this.locate(path, true);
      const covers = (file: string): boolean => file === real || file.startsWith(`${real}${sep}`);
      const project = this.scan();
      const sets = project?.sets.filter((s) => s.files.some((f) => covers(f.path))) ?? [];
      if (sets.length > 0) {
        scan = { sets, traces: new Set(), unseen: [], strays: [] };
        paths = new Set(sets.flatMap((s) => s.files.map((f) => f.path).filter(covers)));
        // All of it was asked for, so that last can choose.
        if (sets.every((s) => s.files.every((f) => covers(f.path)))) paths = undefined;
      } else {
        // The search leaves some directories out, but not when one is asked for.
        if (!statSync(real).isDirectory()) return undefined;
        scan = findMigrations(real);
        if (scan.sets.length === 0) return undefined;
      }
    }
    const { sets, skipped } = chooseSets(scan, wanted, (p) => this.show(p));
    let total = 0;
    const read = sets.map((set) => {
      const selected = selectMigrations(set.files, { ...(paths ? { paths } : {}), ...(last !== undefined ? { last } : {}) });
      const files = loadMigrations(selected, { fileBytes: MAX_FILE_BYTES, totalBytes: MAX_TOTAL_BYTES }, (p) => this.show(p));
      total += files.reduce((n, f) => n + f.sql.length, 0);
      if (total > MAX_TOTAL_BYTES) throw new LintFailure(`The migrations hold more than ${MAX_TOTAL_BYTES / 1_000_000} MB of SQL. Use the CLI for them.`);
      return { set, directory: this.show(set.directory), files };
    });
    return { dialect: sets[0]!.dialect, sets: read.filter((s) => s.files.length > 0), skipped };
  }

  /** Undefined when the project cannot be searched, which must not get in the way of a file that was named. */
  private scan(): ProjectScan | undefined {
    try {
      return findMigrations(this.base);
    } catch (e) {
      if (e instanceof LintFailure) return undefined;
      throw e;
    }
  }

  /** One .sql file, or all of them in a directory. */
  read(path: string): ProjectSql {
    const real = this.locate(path);
    if (!statSync(real).isDirectory()) return { isDirectory: false, files: [this.readFile(real)], links: [] };
    const tree = walkSqlFiles(real, MAX_FILES);
    if (tree.files.length === 0) throw new LintFailure('The directory holds no .sql files.');
    return { isDirectory: true, files: this.readAll(tree.files), links: tree.links.map((l) => this.show(l)) };
  }

  /** The files in a migration directory that come before path. */
  readEarlier(directory: string, path: string): ProjectFile[] {
    const target = this.locate(path);
    const real = this.locate(directory);
    if (!statSync(real).isDirectory()) throw new LintFailure('historyDir is not a directory.');
    const { files } = walkSqlFiles(real, MAX_FILES);
    const at = files.indexOf(target);
    if (at === -1) throw new LintFailure('historyDir does not contain the file in path.');
    return this.readAll(files.slice(0, at));
  }

  private readAll(paths: string[]): ProjectFile[] {
    let total = 0;
    return paths.map((path) => {
      const file = this.readFile(path);
      total += file.sql.length;
      if (total > MAX_TOTAL_BYTES) throw new LintFailure(`The directory holds more than ${MAX_TOTAL_BYTES / 1_000_000} MB of SQL. Use the CLI for it.`);
      return file;
    });
  }

  private readFile(real: string): ProjectFile {
    // O_NOFOLLOW: the checked path must not be swapped for a link in between.
    return { name: this.show(real), sql: readSqlText(real, MAX_FILE_BYTES, constants.O_NOFOLLOW ?? 0) };
  }

  private show(path: string): string {
    return relative(this.base, path).split(sep).join('/').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?') || '.';
  }

  private inside(path: string): boolean {
    const rel = relative(this.base, path);
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  }

  /** Real path of a .sql file or a directory in the project. ops: the ops.json of Prisma 8 is fine too. */
  private locate(path: string, ops = false): string {
    const denied = (): LintFailure => new LintFailure('Only .sql files and directories inside the project can be read.');
    const requested = resolve(this.base, path);
    if (path.includes('\0') || !this.inside(requested)) throw denied();
    const isSql = (p: string): boolean => extname(p).toLowerCase() === '.sql' || (ops && basename(p) === 'ops.json');
    let real: string;
    let isDirectory: boolean;
    try {
      real = realpathSync(requested);
      isDirectory = statSync(real).isDirectory();
    } catch {
      throw isSql(requested) ? new LintFailure('The file does not exist or cannot be read.') : denied();
    }
    if (!this.inside(real) || (!isDirectory && !(isSql(real) && isSql(requested)))) throw denied();
    return real;
  }
}
