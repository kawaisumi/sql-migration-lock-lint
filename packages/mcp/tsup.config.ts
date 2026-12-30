import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts', 'src/worker.ts'],
  format: ['esm'],
  target: 'node20',
  clean: true,
  // The core is bundled so the published package is self-contained. So is the MCP SDK (a devDependency): it brings a
  // web server that stdio never uses, and whose packages can refuse Node.js 20.
  noExternal: ['sql-migration-lock-lint-core'],
  banner: { js: '#!/usr/bin/env node' },
  metafile: true,
  onSuccess: async () => writeLicenses(),
});

/** The licenses of the bundled packages ask to go along with their code. */
function writeLicenses(): void {
  const metafile = 'dist/metafile-esm.json';
  const { inputs } = JSON.parse(readFileSync(metafile, 'utf8')) as { inputs: Record<string, unknown> };
  rmSync(metafile);
  const texts = new Map<string, string>();
  for (const input of Object.keys(inputs).filter((i) => i.includes('node_modules/'))) {
    let dir = dirname(input);
    // Some packages have a package.json without a name in their build directories.
    while (!existsSync(join(dir, 'package.json')) || !JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version) dir = dirname(dir);
    const { name, version, license } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, string>;
    const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
    if (!file) throw new Error(`${name} has no license file.`);
    texts.set(`${name} ${version} (${license})`, readFileSync(join(dir, file), 'utf8').trim());
  }
  const parts = [...texts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([title, text]) => `${title}\n\n${text}\n`);
  writeFileSync('dist/THIRD-PARTY-LICENSES.txt', `This package contains code of these projects.\n\n${parts.join(`\n${'-'.repeat(80)}\n\n`)}`);
}
