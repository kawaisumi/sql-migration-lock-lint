import { constants, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { LintFailure, readSqlText, walkSqlFiles } from 'sql-migration-lock-lint-core/node';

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

  /** Real path of a .sql file or a directory in the project. */
  private locate(path: string): string {
    const denied = (): LintFailure => new LintFailure('Only .sql files and directories inside the project can be read.');
    const requested = resolve(this.base, path);
    if (path.includes('\0') || !this.inside(requested)) throw denied();
    const isSql = (p: string): boolean => extname(p).toLowerCase() === '.sql';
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
