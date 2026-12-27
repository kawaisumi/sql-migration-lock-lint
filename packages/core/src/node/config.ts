import { validateRuleSettings } from '../engine.js';
import { validatePlaceholders } from '../placeholders.js';
import type { Dialect, RuleSetting, Severity } from '../types.js';
import { LintFailure } from './host.js';

export const CONFIG_NAME = '.locklintrc.json';
export const MAX_CONFIG_BYTES = 1_000_000;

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
  throw new LintFailure('Unknown dialect. Use mysql or postgres.');
}

export function parseFailOn(value: unknown): Severity | 'never' {
  if (value === 'error' || value === 'warning' || value === 'info' || value === 'never') return value;
  throw new LintFailure('Unknown fail-on value. Use error, warning, info or never.');
}

/** name: how messages call the file. They never quote its content, which may not be a configuration at all. */
export function parseConfig(text: string, name: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new LintFailure(`Cannot read ${name} as JSON.`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new LintFailure(`${name} must be an object.`);
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!KEYS.has(key)) throw new LintFailure(`Unknown key in ${name}. Allowed: dialect, version, failOn, rules, singleTransaction, placeholders.`);
  }
  const named = <T>(run: () => T): T => {
    try {
      return run();
    } catch (e) {
      throw new LintFailure(`${name}: ${(e as Error).message}`);
    }
  };
  const config: Config = {};
  if (input.dialect !== undefined) config.dialect = named(() => parseDialect(input.dialect));
  if (input.version !== undefined) {
    if (typeof input.version !== 'string') throw new LintFailure(`"version" in ${name} must be a string.`);
    config.version = input.version;
  }
  if (input.failOn !== undefined) config.failOn = named(() => parseFailOn(input.failOn));
  if (input.singleTransaction !== undefined) {
    if (typeof input.singleTransaction !== 'boolean') throw new LintFailure(`"singleTransaction" in ${name} must be true or false.`);
    config.singleTransaction = input.singleTransaction;
  }
  if (input.placeholders !== undefined) config.placeholders = named(() => Object.fromEntries(validatePlaceholders(input.placeholders)));
  if (input.rules !== undefined) {
    if (typeof input.rules !== 'object' || input.rules === null || Array.isArray(input.rules)) {
      throw new LintFailure(`"rules" in ${name} must be an object.`);
    }
    config.rules = named(() => validateRuleSettings(input.rules as Record<string, unknown>));
  }
  return config;
}
