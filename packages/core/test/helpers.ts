import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Dialect, LintOptions } from '../src/index.js';

export const FIXTURES = fileURLToPath(new URL('../../../fixtures', import.meta.url));

export interface Fixture {
  name: string;
  sql: string;
  options: LintOptions;
  /** "line ruleId", sorted. */
  expected: string[];
  /** "line ruleId severity", for markers such as rule(warning). */
  severities: string[];
  /** Rules that a line documents as not triggering. */
  ok: string[];
}

export function loadFixtures(): Fixture[] {
  return readdirSync(FIXTURES, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.sql'))
    .map((e) => {
      const path = join(e.parentPath, e.name);
      const sql = readFileSync(path, 'utf8');
      const header = /^-- test: (.*)$/m.exec(sql)?.[1];
      if (!header) throw new Error(`${path} has no "-- test:" header`);
      const params = Object.fromEntries(header.split(/\s+/).map((p) => p.split('=')));
      const expected: string[] = [];
      const ok: string[] = [];
      const severities: string[] = [];
      sql.split('\n').forEach((line, i) => {
        const e2 = /-- expect: (.*)$/.exec(line)?.[1];
        const o = /-- ok: (.*)$/.exec(line)?.[1];
        for (const marker of e2?.split(/,\s*/) ?? []) {
          const [, rule, severity] = /^([^(]+)(?:\((\w+)\))?$/.exec(marker)!;
          expected.push(`${i + 1} ${rule}`);
          if (severity) severities.push(`${i + 1} ${rule} ${severity}`);
        }
        for (const r of o?.split(/,\s*/) ?? []) ok.push(r);
      });
      return {
        name: relative(FIXTURES, path),
        sql,
        options: { dialect: params.dialect as Dialect, version: params.version, ...(params.mode ? { mode: params.mode } : {}), ...(params.runner ? { runner: params.runner } : {}), ...(params.singleTransaction ? { singleTransaction: params.singleTransaction === 'true' } : {}) },
        expected: expected.sort(),
        severities,
        ok,
      } as Fixture;
    });
}
