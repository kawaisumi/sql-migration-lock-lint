import { statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { MAX_INPUT_LENGTH } from 'sql-migration-lock-lint-core';
import { decode as decodeText, LintFailure, readSqlText, walkSqlFiles } from 'sql-migration-lock-lint-core/node';

/** An expected failure that is shown without a stack trace. Exit code 2. */
export class UsageError extends Error {}

/** Path for messages and reports: relative, forward slashes, no invisible characters. */
export function displayPath(path: string, cwd = process.cwd()): string {
  const rel = relative(cwd, path) || path;
  const shown = (rel.startsWith('..') ? path : rel).split(sep).join('/').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
  // GitHub Actions runs log lines that start with "::" as commands.
  return shown.startsWith(':') ? `./${shown}` : shown;
}

export interface Inputs {
  files: string[];
  /** Links inside a directory that were not followed. */
  links: string[];
}

export function collectFiles(targets: string[]): Inputs {
  const files = new Set<string>();
  const links: string[] = [];
  for (const target of targets) {
    let isDirectory: boolean;
    try {
      isDirectory = statSync(target).isDirectory();
    } catch {
      throw new UsageError(`Cannot open ${displayPath(target)}.`);
    }
    if (!isDirectory) {
      files.add(target);
      continue;
    }
    const tree = walkSqlFiles(target);
    if (tree.files.length + tree.links.length === 0) throw new UsageError(`No .sql files in ${displayPath(target)}.`);
    for (const f of tree.files) files.add(f);
    links.push(...tree.links);
  }
  return { files: [...files], links };
}

/** The files of a migration directory that come before the first checked file. */
export function earlierFiles(directory: string, targets: string[]): string[] {
  const { files } = collectFiles([directory]);
  const checked = new Set(targets.map((t) => resolve(t)));
  const first = files.findIndex((f) => checked.has(resolve(f)));
  if (first === -1) throw new UsageError(`--history ${displayPath(directory)} does not contain the checked file.`);
  return files.slice(0, first);
}

function guarded<T>(name: string, run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (e instanceof LintFailure) throw new UsageError(`Cannot read ${name}. ${e.message}`);
    throw e;
  }
}

export function readSqlFile(path: string, maxBytes = MAX_INPUT_LENGTH * 4): string {
  const name = displayPath(path);
  return checkLength(guarded(name, () => readSqlText(path, maxBytes)), name);
}

export function decode(data: Buffer, name: string): string {
  return checkLength(guarded(name, () => decodeText(data)), name);
}

function checkLength(text: string, name: string): string {
  if (text.length > MAX_INPUT_LENGTH) throw new UsageError(`${name} is too large.`);
  return text;
}
