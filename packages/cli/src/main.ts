import { Command, CommanderError } from 'commander';
import {
  MAX_INPUT_LENGTH,
  notChecked,
  resolveVersion,
  validatePlaceholders,
  ruleCatalog,
  type LintMode,
  type Severity,
} from 'sql-migration-lock-lint-core';
import { EngineHost, LintFailure } from 'sql-migration-lock-lint-core/node';
import pkg from '../package.json' with { type: 'json' };
import { loadConfig, parseDialect, parseFailOn } from './config.js';
import { collectFiles, decode, displayPath, earlierFiles, readSqlFile, UsageError } from './files.js';
import { format, type FileResult, type Format } from './format.js';

/** 0: nothing at or above --fail-on, 1: findings, 2: the check itself did not run. */
const EXIT = { ok: 0, findings: 1, usage: 2 } as const;
const RANK: Record<Severity | 'never', number> = { info: 0, warning: 1, error: 2, never: 3 };

/** Generous, but a CI job must not hang on one file. */
const LIMITS = { fileMs: 60_000, totalMs: 300_000, memoryMb: 2048 };

interface LintFlags {
  dialect?: string;
  version?: string;
  mode: string;
  failOn?: string;
  format: string;
  config?: string;
  history?: string;
  color: boolean;
  singleTransaction?: boolean;
  placeholder: string[];
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_INPUT_LENGTH * 4) throw new UsageError('The input is too large.');
    chunks.push(chunk);
  }
  return decode(Buffer.concat(chunks), 'stdin');
}

async function runLint(targets: string[], flags: LintFlags): Promise<number> {
  const config = loadConfig(flags.config);
  const dialectInput = flags.dialect ?? config.dialect;
  if (dialectInput === undefined) throw new UsageError('Choose a database with --dialect mysql or --dialect postgres.');
  const dialect = parseDialect(dialectInput);
  const failOn = parseFailOn(flags.failOn ?? config.failOn ?? 'error');
  if (!['text', 'json', 'sarif'].includes(flags.format)) throw new UsageError('Unknown format. Use text, json or sarif.');
  if (!['migration', 'query'].includes(flags.mode)) throw new UsageError('Unknown mode. Use migration or query.');
  const version = flags.version ?? config.version;
  try {
    resolveVersion(dialect, version);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }

  const singleTransaction = flags.singleTransaction ?? config.singleTransaction;
  const placeholders = { ...config.placeholders, ...parsePlaceholders(flags.placeholder) };

  const stdin = targets.length === 0 || (targets.length === 1 && targets[0] === '-');
  if (stdin && process.stdin.isTTY) throw new UsageError('Pass a file or directory, or pipe SQL into the command.');
  const { files, links } = stdin ? { files: ['stdin.sql'], links: [] } : collectFiles(targets);
  const earlier = flags.history === undefined ? [] : earlierFiles(flags.history, files);
  const sources = [
    ...earlier.map((path) => ({ name: displayPath(path), sql: readSqlFile(path), historyOnly: true })),
    ...(stdin ? [{ name: 'stdin.sql', sql: await readStdin() }] : files.map((path) => ({ name: displayPath(path), sql: readSqlFile(path) }))),
  ];

  const engine = new EngineHost(new URL('./worker.js', import.meta.url), LIMITS);
  const results: FileResult[] = [];
  try {
    const options = {
      dialect,
      mode: flags.mode as LintMode,
      placeholders,
      ...(singleTransaction !== undefined ? { singleTransaction } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(config.rules ? { rules: config.rules } : {}),
    };
    const linted = await engine.lint({ files: sources, options });
    linted.forEach((result, i) => results.push({ file: sources[earlier.length + i]!.name, ...result }));
  } catch (e) {
    if (!(e instanceof LintFailure)) throw e;
    throw new UsageError(`${sources[e.fileIndex ?? 0]?.name ?? 'The input'}: ${e.message}`);
  } finally {
    await engine.close();
  }
  for (const link of links) {
    const diagnostics = [notChecked('Symbolic links are not followed.')];
    const { version: text } = results[0] ?? { version: version ?? '' };
    results.push({ file: displayPath(link), dialect, version: text, statements: 0, verdict: 'unsafe', diagnostics, ignored: [] });
  }

  await write(format(results, flags.format as Format, flags.color && useColor()));
  const failed = results.some((r) => r.diagnostics.some((d) => RANK[d.severity] >= RANK[failOn]));
  return failed ? EXIT.findings : EXIT.ok;
}

function parsePlaceholders(flags: string[]): Record<string, string> {
  const pairs = flags.map((flag) => {
    const at = flag.indexOf('=');
    if (at < 1) throw new UsageError('Write --placeholder as name=value.');
    return [flag.slice(0, at), flag.slice(at + 1)] as const;
  });
  try {
    return Object.fromEntries(validatePlaceholders(Object.fromEntries(pairs)));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

function useColor(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

function write(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // A reader that went away (head, less) does not change the result.
    process.stdout.write(text, (error) => (error && (error as NodeJS.ErrnoException).code !== 'EPIPE' ? reject(error) : resolve()));
  });
}

function explain(id: string, flags: { dialect?: string }): string {
  const rule = ruleCatalog.find((r) => r.id === id);
  if (!rule) throw new UsageError('Unknown rule. Run "lock-lint rules" for the list.');
  const dialect = flags.dialect ? parseDialect(flags.dialect) : rule.dialects[0]!;
  const doc = rule.docs[dialect];
  if (!doc) throw new UsageError(`${rule.id} does not apply to ${dialect}.`);
  return [
    `${rule.id} (${rule.severity})`,
    doc.title,
    '',
    doc.why,
    '',
    ...doc.versionNotes.map((n) => `- ${n}`),
    '',
    'Unsafe:',
    doc.unsafe,
    '',
    'Safe:',
    doc.safe,
    '',
    ...doc.references,
    '',
  ].join('\n');
}

async function main(argv: string[]): Promise<number> {
  let exit: number = EXIT.ok;
  const program = new Command('lock-lint')
    .description('Finds SQL migrations that lock or rewrite tables in MySQL 8 and PostgreSQL.')
    .exitOverride();
  program.option('--tool-version', 'print the version of this tool').action(async (flags: { toolVersion?: boolean }) => {
    if (flags.toolVersion) await write(`${pkg.version}\n`);
    else program.help();
  });
  program
    .command('lint')
    .description('check files, directories or stdin')
    .argument('[paths...]', 'SQL files or directories, "-" or nothing for stdin')
    .option('-d, --dialect <name>', 'mysql or postgres')
    .option('--version <version>', 'version of the database server, for example 8.0.28 or 15')
    .option('--mode <mode>', 'migration, or query to skip rules about how a migration runs', 'migration')
    .option('--fail-on <severity>', 'exit with 1 at this severity: error, warning, info or never (default: error)')
    .option('-f, --format <format>', 'text, json or sarif', 'text')
    .option('-c, --config <path>', 'configuration file (default: nearest .locklintrc.json)')
    .option('--history <dir>', 'migration directory whose earlier files are read first, but not reported')
    .option('--single-transaction', 'the migration tool runs each file in one transaction (PostgreSQL)')
    .option('--placeholder <name=value>', 'value for ${name} in the SQL, can be repeated', (value, all: string[]) => [...all, value], [] as string[])
    .option('--no-color', 'plain text output')
    .action(async (paths: string[], flags: LintFlags) => {
      exit = await runLint(paths, flags);
    });
  program
    .command('rules')
    .description('list all rules')
    .action(async () => {
      const rows = ruleCatalog.map((r) => `${r.id.padEnd(34)}${r.severity.padEnd(9)}${r.docs[r.dialects[0]!]!.title}`);
      await write(`${rows.join('\n')}\n`);
    });
  program
    .command('explain')
    .description('show why a rule exists and how to fix it')
    .argument('<rule>')
    .option('-d, --dialect <name>', 'mysql or postgres')
    .action(async (id: string, flags: { dialect?: string }) => {
      await write(explain(id, flags));
    });
  await program.parseAsync(argv);
  return exit;
}

process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code !== 'EPIPE') throw e;
});

try {
  process.exitCode = await main(process.argv);
} catch (e) {
  if (e instanceof CommanderError) process.exitCode = e.exitCode === 0 ? EXIT.ok : EXIT.usage;
  else {
    // Internal errors are shown without details, because those can quote the input.
    const message = e instanceof UsageError ? e.message : 'Internal error. The SQL was not checked.';
    process.stderr.write(`lock-lint: ${message}\n`);
    process.exitCode = EXIT.usage;
  }
}
