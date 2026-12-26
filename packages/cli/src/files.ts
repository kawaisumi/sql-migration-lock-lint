import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { MAX_INPUT_LENGTH } from 'sql-migration-lock-lint-core';

/** An expected failure that is shown without a stack trace. Exit code 2. */
export class UsageError extends Error {}

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git']);

/** Path for messages and reports: relative, forward slashes, no control characters. */
export function displayPath(path: string, cwd = process.cwd()): string {
  const rel = relative(cwd, path) || path;
  const shown = rel.startsWith('..') ? path : rel;
  // eslint-disable-next-line no-control-regex
  return shown.split(sep).join('/').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?');
}

/** .sql files in natural order (V2 before V10), so earlier migrations are seen first. */
export function collectFiles(targets: string[]): string[] {
  const files = new Set<string>();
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
    const found: string[] = [];
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        // Symbolic links are not followed: they can loop or leave the directory.
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(path);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.sql')) found.push(path);
      }
    };
    visit(target);
    if (found.length === 0) throw new UsageError(`No .sql files in ${displayPath(target)}.`);
    const collator = new Intl.Collator('en', { numeric: true });
    for (const f of found.sort((a, b) => collator.compare(a, b))) files.add(f);
  }
  return [...files];
}

export function readSqlFile(path: string): string {
  let fd: number;
  try {
    // O_NONBLOCK keeps a named pipe from hanging the process.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw new UsageError(`Cannot open ${displayPath(path)}.`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new UsageError(`${displayPath(path)} is not a regular file.`);
    if (stat.size > MAX_INPUT_LENGTH * 4) throw new UsageError(`${displayPath(path)} is too large.`);
    return decode(readFileSync(fd), displayPath(path));
  } finally {
    closeSync(fd);
  }
}

export function decode(data: Buffer, name: string): string {
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) {
    throw new UsageError(`${name} is UTF-16. Convert it to UTF-8.`);
  }
  const text = data.toString('utf8');
  if (text.length > MAX_INPUT_LENGTH) throw new UsageError(`${name} is too large.`);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
