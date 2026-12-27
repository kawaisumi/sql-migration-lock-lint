import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { EngineHost } from 'sql-migration-lock-lint-core/node';
import pkg from '../package.json' with { type: 'json' };
import { createServer } from './server.js';

const USAGE = `sql-migration-lock-lint-mcp [--root <directory>]

MCP server on stdio. --root limits which .sql files can be read (default: the current directory).
`;

let values: { root?: string | undefined; help?: boolean | undefined; version?: boolean | undefined };
try {
  ({ values } = parseArgs({
    options: { root: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' } },
  }));
} catch {
  process.stderr.write(USAGE);
  process.exit(2);
}
if (values.help || values.version) {
  process.stdout.write(values.help ? USAGE : `${pkg.version}\n`);
  process.exit(0);
}

const engine = new EngineHost(new URL('./worker.js', import.meta.url));
await engine.warmUp();
const server = createServer(engine, values.root ?? process.cwd());
const transport = new StdioServerTransport();
// The client closing stdin is the normal way for a stdio server to end.
process.stdin.on('end', () => void engine.close().then(() => process.exit(0)));
await server.connect(transport);
