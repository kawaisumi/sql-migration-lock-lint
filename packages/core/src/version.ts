import type { Dialect } from './types.js';

export type Version = readonly [number, number, number];

/** Lowest supported version: with no --version, rules assume the worst case. */
export const DEFAULT_VERSION: Record<Dialect, string> = { mysql: '8.0.0', postgres: '14.0.0' };

/** Accepts "8", "8.0", "8.0.28" and server strings such as "8.0.28-log". */
export function parseVersion(input: string): Version {
  const m = /^v?(\d{1,4})(?:\.(\d{1,4}))?(?:\.(\d{1,4}))?(?:[-+ ~].*)?$/.exec(input.trim());
  if (!m) throw new Error('Invalid version. Use a form such as 8.0.28 or 15.');
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

export function atLeast(v: Version, major: number, minor = 0, patch = 0): boolean {
  if (v[0] !== major) return v[0] > major;
  if (v[1] !== minor) return v[1] > minor;
  return v[2] >= patch;
}

export function resolveVersion(dialect: Dialect, input?: string): { version: Version; text: string } {
  const version = parseVersion(input ?? DEFAULT_VERSION[dialect]);
  if (dialect === 'mysql' && !atLeast(version, 8)) throw new Error('MySQL versions before 8.0 are not supported.');
  // Newer means fewer findings, so the version of the wrong server must not pass.
  if (dialect === 'mysql' && atLeast(version, 13)) throw new Error(`MySQL ${version[0]} does not exist. Is this the version of a PostgreSQL server?`);
  if (dialect === 'postgres' && !atLeast(version, 14)) {
    throw new Error('PostgreSQL versions before 14 are not supported.');
  }
  return { version, text: version.join('.') };
}
