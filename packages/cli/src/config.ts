import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { validatePlaceholders, validateRuleSettings, type Dialect, type RuleSetting, type Severity } from 'sql-migration-lock-lint-core';
import { displayPath, readSqlFile, UsageError } from './files.js';

export const CONFIG_NAME = '.locklintrc.json';

export interface Config {
  dialect?: Dialect;
  version?: string;
  failOn?: Severity | 'never';
  rules?: Record<string, RuleSetting>;
  singleTransaction?: boolean;
  placeholders?: Record<string, string>;
}

const KEYS = new Set(['$schema', 'dialect', 'version', 'failOn', 'rules', 'singleTransaction', 'placeholders']);

export function parseDialect(value: unknown): Dialect {
  if (value === 'mysql') return 'mysql';
  if (value === 'postgres' || value === 'postgresql' || value === 'pg') return 'postgres';
  throw new UsageError('Unknown dialect. Use mysql or postgres.');
}

export function parseFailOn(value: unknown): Severity | 'never' {
  if (value === 'error' || value === 'warning' || value === 'info' || value === 'never') return value;
  throw new UsageError('Unknown fail-on value. Use error, warning, info or never.');
}

/** Explicit path, or the nearest file from cwd up to the repository root. */
export function loadConfig(explicit?: string, cwd = process.cwd()): Config {
  const path = explicit ?? findConfig(cwd);
  if (path === undefined) return {};
  const name = displayPath(path);
  const text = readSqlFile(path, 1_000_000);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The JSON error message quotes the file, which may not be a config file at all.
    throw new UsageError(`Cannot read ${name} as JSON.`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new UsageError(`${name} must be an object.`);
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!KEYS.has(key)) throw new UsageError(`Unknown key in ${name}. Allowed: dialect, version, failOn, rules, singleTransaction, placeholders.`);
  }
  const config: Config = {};
  if (input.dialect !== undefined) config.dialect = parseDialect(input.dialect);
  if (input.version !== undefined) {
    if (typeof input.version !== 'string') throw new UsageError(`"version" in ${name} must be a string.`);
    config.version = input.version;
  }
  if (input.failOn !== undefined) config.failOn = parseFailOn(input.failOn);
  if (input.singleTransaction !== undefined) {
    if (typeof input.singleTransaction !== 'boolean') throw new UsageError(`"singleTransaction" in ${name} must be true or false.`);
    config.singleTransaction = input.singleTransaction;
  }
  if (input.placeholders !== undefined) {
    try {
      config.placeholders = Object.fromEntries(validatePlaceholders(input.placeholders));
    } catch (e) {
      throw new UsageError(`${name}: ${(e as Error).message}`);
    }
  }
  if (input.rules !== undefined) {
    if (typeof input.rules !== 'object' || input.rules === null || Array.isArray(input.rules)) {
      throw new UsageError(`"rules" in ${name} must be an object.`);
    }
    try {
      config.rules = validateRuleSettings(input.rules as Record<string, unknown>);
    } catch (e) {
      throw new UsageError(`${name}: ${(e as Error).message}`);
    }
  }
  return config;
}

function findConfig(cwd: string): string | undefined {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, CONFIG_NAME);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (existsSync(join(dir, '.git')) || parent === dir) return undefined;
    dir = parent;
  }
}
