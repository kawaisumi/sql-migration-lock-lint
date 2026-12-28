const UNITS: Record<string, number> = { us: 0.001, ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * What the default of Strong Migrations and its advice for the database role are.
 * squawk recommends 1 second. Everything on the table waits for this long.
 */
export const DEFAULT_MAX_LOCK_TIMEOUT = 10_000;
const SUGGESTED = 5_000;

/** Milliseconds, rounded as the server does. Undefined for 0, which means no timeout, and for anything that is not a constant duration. */
export function timeoutMs(value: string | null | undefined): number | undefined {
  const m = /^\s*(\d+(?:\.\d*)?|\.\d+)\s*(us|ms|s|min|h|d)?\s*$/.exec(value ?? '');
  if (!m) return undefined;
  const ms = Math.round(Number(m[1]) * UNITS[m[2] ?? 'ms']!);
  return ms >= 1 && ms <= 2_147_483_647 ? ms : undefined;
}

export function formatTimeout(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000}min` : ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

/** A statement that respects the limit, or suggested SQL would be reported itself. */
export function setLockTimeout(limit: number): string {
  return `SET lock_timeout = '${formatTimeout(Math.min(SUGGESTED, limit))}';`;
}
