/** Node.js helpers shared by the CLI and the MCP server. The engine itself does no I/O. */
export { EngineHost, LintFailure, type LintRequest } from './host.js';
export { decode, readSqlText, walkSqlFiles, type SqlTree } from './files.js';
