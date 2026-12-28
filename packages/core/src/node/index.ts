/** Node.js helpers shared by the CLI and the MCP server. The engine itself does no I/O. */
export { EngineHost, LintFailure, type LintRequest } from './host.js';
export { decode, readSqlText, walkSqlFiles, type SqlTree } from './files.js';
export { CONFIG_NAME, MAX_CONFIG_BYTES, parseConfig, parseDialect, parseFailOn, type Config } from './config.js';
export {
  ANY_TOOL,
  applicableRuns,
  chooseSets,
  findMigrations,
  finishResult,
  lintAsRun,
  loadMigrations,
  runsOf,
  selectMigrations,
  SKIPPED_NOTE,
  type LoadedMigration,
  type MigrationFile,
  type MigrationSet,
  type ProjectScan,
  type RunBy,
  type TransactionSetting,
} from './project.js';
