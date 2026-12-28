import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

describe('the MCP Registry entry', () => {
  const server = read('../../../server.json');
  const pkg = read('../package.json');

  // The registry accepts an entry only when the published package names it.
  it('names the package and its version', () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.version).toBe(pkg.version);
    expect(server.packages).toEqual([{ registryType: 'npm', identifier: pkg.name, version: pkg.version, transport: { type: 'stdio' } }]);
  });

  it('keeps the description within the limit of the registry', () => {
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
