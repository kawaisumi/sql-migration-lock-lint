import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts', 'src/worker.ts'],
  format: ['esm'],
  target: 'node20',
  clean: true,
  // The core is bundled so the published package is self-contained.
  noExternal: ['sql-migration-lock-lint-core'],
  banner: { js: '#!/usr/bin/env node' },
});
