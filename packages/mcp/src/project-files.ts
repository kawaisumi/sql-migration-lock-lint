import { constants, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { LintFailure } from './engine-host.js';

export const MAX_FILE_BYTES = 2_000_000;

/**
 * Reads one .sql file inside the project root. The path comes from a model and
 * may be steered by text the model has read, so nothing outside the root is
 * reachable, neither with ".." nor through a symbolic link. Errors do not say
 * whether a file outside the root exists.
 */
export async function readMigration(root: string, path: string): Promise<{ sql: string; shown: string }> {
  const base = realpathSync(root);
  const requested = resolve(base, path);
  const denied = (): LintFailure => new LintFailure('Only .sql files inside the project directory can be read.');
  const inside = (p: string): boolean => {
    const rel = relative(base, p);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  if (path.includes('\0') || !inside(requested) || extname(requested).toLowerCase() !== '.sql') throw denied();

  let real: string;
  try {
    real = realpathSync(requested);
  } catch {
    throw new LintFailure('The file does not exist or cannot be read.');
  }
  if (!inside(real) || extname(real).toLowerCase() !== '.sql') throw denied();

  // O_NOFOLLOW: the checked path must not be swapped for a link in between.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(real, flags).catch(() => {
    throw new LintFailure('The file does not exist or cannot be read.');
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw denied();
    if (stat.size > MAX_FILE_BYTES) throw new LintFailure(`The file is larger than ${MAX_FILE_BYTES} bytes. Use the CLI for it.`);
    const data = await file.readFile();
    if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) {
      throw new LintFailure('The file is UTF-16. Convert it to UTF-8.');
    }
    return { sql: data.toString('utf8').replace(/^\ufeff/, ''), shown: relative(base, real).split(sep).join('/') };
  } finally {
    await file.close();
  }
}
