import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { LintFailure } from './host.js';

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git']);

export interface SqlTree {
  /** In natural order (V2 before V10), so earlier migrations are seen first. */
  files: string[];
  /** Links that were not followed and whose target is not part of files. */
  links: string[];
}

/** Finds .sql files. Links are not followed, because they can loop or leave the directory. */
export function walkSqlFiles(root: string, maxFiles = Number.POSITIVE_INFINITY): SqlTree {
  const files: string[] = [];
  const links: string[] = [];
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) links.push(path);
      else if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.sql')) {
        files.push(path);
        if (files.length > maxFiles) throw new LintFailure(`The directory holds more than ${maxFiles} .sql files. Check a part of it.`);
      }
    }
  }
  const collator = new Intl.Collator('en', { numeric: true });
  files.sort((a, b) => collator.compare(a, b));
  return { files, links: links.length === 0 ? [] : links.filter((link) => isMissed(link, root)).sort() };
}

/** A link matters when it hides SQL that the walk did not see. */
function isMissed(link: string, root: string): boolean {
  let target: string;
  try {
    target = realpathSync(link);
  } catch {
    return link.toLowerCase().endsWith('.sql');
  }
  if (`${target}${sep}`.startsWith(`${realpathSync(root)}${sep}`)) return false;
  if (link.toLowerCase().endsWith('.sql') || target.toLowerCase().endsWith('.sql')) return true;
  try {
    return readdirSync(target).length > 0;
  } catch {
    return false;
  }
}

/** Reads a regular file. A device or a named pipe would never end. */
export function readSqlText(path: string, maxBytes: number, flags = 0): string {
  let fd: number;
  try {
    // O_NONBLOCK keeps a named pipe from hanging the process.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | flags);
  } catch {
    throw new LintFailure('The file does not exist or cannot be read.');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new LintFailure('It is not a regular file.');
    if (stat.size > maxBytes) throw new LintFailure(`The file is larger than ${maxBytes} bytes.`);
    return decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

export function decode(data: Buffer): string {
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) {
    throw new LintFailure('The file is UTF-16. Convert it to UTF-8.');
  }
  return data.toString('utf8').replace(/^\ufeff/, '');
}
