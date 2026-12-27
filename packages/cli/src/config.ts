import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CONFIG_NAME, MAX_CONFIG_BYTES, parseConfig, type Config } from 'sql-migration-lock-lint-core/node';
import { displayPath, readSqlFile } from './files.js';

/** Explicit path, or the nearest file from the start directory up to the repository root. */
export function loadConfig(explicit?: string, start = process.cwd()): Config {
  const path = explicit ?? upwards(start, CONFIG_NAME, true);
  return path === undefined ? {} : parseConfig(readSqlFile(path, MAX_CONFIG_BYTES), displayPath(path));
}

/** Directory that holds .git, or undefined outside of a repository. */
export function repositoryRoot(start = process.cwd()): string | undefined {
  const git = upwards(start, '.git', false);
  return git === undefined ? undefined : dirname(git);
}

function upwards(start: string, name: string, stopAtRepository: boolean): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir || (stopAtRepository && existsSync(join(dir, '.git')))) return undefined;
    dir = parent;
  }
}
