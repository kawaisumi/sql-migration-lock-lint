import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  engines?: { node?: string };
}

const packages = fileURLToPath(new URL('../../', import.meta.url));
const manifest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;

function directoryOf(name: string, from: string): string {
  const paths = createRequire(join(from, 'package.json')).resolve.paths(name) ?? [];
  const found = paths.map((p) => join(p, name)).find((d) => existsSync(join(d, 'package.json')));
  if (!found) throw new Error(`${name} is not installed.`);
  return found;
}

describe.each(['core', 'cli', 'mcp'])('the published package %s', (name) => {
  const dir = join(packages, name);

  // Yarn 1 refuses to install when any package below asks for a newer Node.js (0.1.0 and 0.1.1, through the MCP SDK).
  it('has only dependencies that accept Node.js 20.0', () => {
    const seen = new Set<string>();
    const visit = (at: string): void => {
      for (const dependency of Object.keys(manifest(at).dependencies ?? {})) {
        const next = directoryOf(dependency, at);
        if (seen.has(next)) continue;
        seen.add(next);
        expect(manifest(next).engines?.node ?? '>=0', dependency).toMatch(/^>= ?(1?\d(\.\d+)*|20(\.0)*)$/);
        visit(next);
      }
    };
    visit(dir);
    expect(seen.size).toBeGreaterThan(1);
  });

  it('declares every package that its code loads', () => {
    const known = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`), ...Object.keys(manifest(dir).dependencies ?? {})]);
    const loaded = new Set<string>();
    for (const file of readdirSync(join(dir, 'dist')).filter((f) => f.endsWith('.js'))) {
      const source = readFileSync(join(dir, 'dist', file), 'utf8');
      for (const [, module] of source.matchAll(/^import (?:[^;'"]* from )?["']([^."'][^"']*)["'];/gm)) loaded.add(module!);
    }
    const names = [...loaded].map((m) => (m.startsWith('node:') || builtinModules.includes(m) ? m : m.split('/').slice(0, m.startsWith('@') ? 2 : 1).join('/')));
    expect(names.length).toBeGreaterThan(1);
    expect(names.filter((m) => !known.has(m))).toEqual([]);
    // Also holds for the code of other projects that is bundled.
    expect(names.filter((m) => /^(node:)?(https?|http2|net|tls|dgram|dns|child_process|inspector)$/.test(m))).toEqual([]);
  });
});

it('the MCP package names the licenses of the code that it contains', () => {
  const text = readFileSync(join(dirname(packages), 'packages/mcp/dist/THIRD-PARTY-LICENSES.txt'), 'utf8');
  for (const name of ['@modelcontextprotocol/sdk', 'zod', 'ajv']) expect(text).toMatch(new RegExp(`^${name} \\d.*\\(MIT\\)$`, 'm'));
  // All are compatible with MIT.
  for (const [, license] of text.matchAll(/^\S+ \d+\.\S+ \((.*)\)$/gm)) expect(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause']).toContain(license);
});
