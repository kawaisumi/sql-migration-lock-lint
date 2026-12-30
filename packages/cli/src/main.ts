import { Command, CommanderError } from 'commander';
import {
  MAX_INPUT_LENGTH,
  notChecked,
  resolveVersion,
  validatePlaceholders,
  ruleCatalog,
  type Dialect,
  type LintMode,
  type LintOptions,
  type Severity,
} from 'sql-migration-lock-lint-core';
import { EngineHost, finishResult, lintAsRun, LintFailure, parseDialect, parseFailOn, type Config, type LoadedMigration, type RunBy } from 'sql-migration-lock-lint-core/node';
import pkg from '../package.json' with { type: 'json' };
import { loadConfig } from './config.js';
import { collectFiles, decode, displayPath, earlierFiles, readSqlFile, UsageError } from './files.js';
import { defuse, format, type FileResult, type Format } from './format.js';
import { projectRuns, readProject } from './project.js';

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

interface Settings {
  dialect: Dialect | undefined;
  failOn: Severity | 'never';
  version: string | undefined;
  options: Omit<LintOptions, 'dialect' | 'history'>;
}

function settingsOf(flags: LintFlags, config: Config): Settings {
  const dialectInput = flags.dialect ?? config.dialect;
  const dialect = dialectInput === undefined ? undefined : parseDialect(dialectInput);
  const failOn = parseFailOn(flags.failOn ?? config.failOn ?? 'error');
  if (!['text', 'json', 'sarif'].includes(flags.format)) throw new UsageError('Unknown format. Use text, json or sarif.');
  if (!['migration', 'query'].includes(flags.mode)) throw new UsageError('Unknown mode. Use migration or query.');
  // A pull request can change the file, so its effect is said each time.
  const off = Object.entries(config.rules ?? {}).flatMap(([id, setting]) => ((Array.isArray(setting) ? setting[0] : setting) === 'off' ? [id] : []));
  if (off.length > 0) process.stderr.write(`Rules that the configuration switches off: ${off.join(', ')}\n`);
  const version = flags.version ?? config.version;
  const singleTransaction = flags.singleTransaction ?? config.singleTransaction;
  return {
    dialect,
    failOn,
    version,
    options: {
      mode: flags.mode as LintMode,
      placeholders: { ...config.placeholders, ...parsePlaceholders(flags.placeholder) },
      ...(singleTransaction !== undefined ? { singleTransaction } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(config.rules ? { rules: config.rules } : {}),
    },
  };
}

function checkVersion(dialect: Dialect, version: string | undefined): void {
  try {
    resolveVersion(dialect, version);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

/** Checks one history. Returns a result for each file that is not only context. */
async function lintHistory(engine: EngineHost, files: LoadedMigration[], options: Omit<LintOptions, 'history'>, runs?: RunBy[][]): Promise<FileResult[]> {
  try {
    const reported = files.filter((f) => !f.historyOnly);
    const linted = await lintAsRun(engine, { files: files.map(({ lines: _l, problems: _p, ...f }) => f), options }, runs ?? reported.map(() => []));
    return linted.map((result, i) => ({ file: reported[i]!.name, ...finishResult(result, reported[i]!) }));
  } catch (e) {
    if (!(e instanceof LintFailure)) throw e;
    throw new UsageError(`${files[e.fileIndex ?? 0]?.name ?? 'The input'}: ${e.message}`);
  }
}

async function withEngine<T>(run: (engine: EngineHost) => Promise<T>): Promise<T> {
  const engine = new EngineHost(new URL('./worker.js', import.meta.url), LIMITS);
  try {
    return await run(engine);
  } finally {
    await engine.close();
  }
}

async function report(results: FileResult[], flags: LintFlags, failOn: Settings['failOn']): Promise<number> {
  await write(format(results, flags.format as Format, flags.color && useColor()));
  const failed = results.some((r) => r.diagnostics.some((d) => RANK[d.severity] >= RANK[failOn]));
  return failed ? EXIT.findings : EXIT.ok;
}

async function runLint(targets: string[], flags: LintFlags & { history?: string }): Promise<number> {
  const { dialect, failOn, version, options } = settingsOf(flags, loadConfig(flags.config));
  if (dialect === undefined) throw new UsageError('Choose a database with --dialect mysql or --dialect postgres.');
  checkVersion(dialect, version);

  const stdin = targets.length === 0 || (targets.length === 1 && targets[0] === '-');
  if (stdin && process.stdin.isTTY) throw new UsageError('Pass a file or directory, or pipe SQL into the command.');
  const { files, links } = stdin ? { files: ['stdin.sql'], links: [] } : collectFiles(targets);
  const earlier = flags.history === undefined ? [] : earlierFiles(flags.history, files);
  const read = (path: string): LoadedMigration => ({ name: displayPath(path), sql: readSqlFile(path), problems: [] });
  const sources = [
    ...earlier.map((path) => ({ ...read(path), historyOnly: true })),
    ...(stdin ? [{ name: 'stdin.sql', sql: await readStdin(), problems: [] }] : files.map(read)),
  ];
  const setting = flags.singleTransaction !== undefined || options.mode === 'query' ? 'call' : options.singleTransaction !== undefined ? 'configuration' : undefined;
  const { runs, note } = projectRuns(dialect, stdin ? [undefined] : files, setting);
  if (note !== undefined) process.stderr.write(`${note}\n`);
  const results = await withEngine((engine) => lintHistory(engine, sources, { ...options, dialect }, runs));
  for (const link of links) {
    const diagnostics = [notChecked('Symbolic links are not followed.')];
    const { version: text } = results[0] ?? { version: version ?? '' };
    results.push({ file: displayPath(link), dialect, version: text, statements: 0, verdict: 'unsafe', diagnostics, ignored: [] });
  }
  return report(results, flags, failOn);
}

interface CheckFlags extends LintFlags {
  only?: string;
  last?: string;
}

async function runCheck(directory: string, flags: CheckFlags): Promise<number> {
  const { dialect: wanted, failOn, version, options } = settingsOf(flags, loadConfig(flags.config, directory));
  if (wanted !== undefined) checkVersion(wanted, version);
  if (flags.only !== undefined && flags.last !== undefined) throw new UsageError('Use either --only or --last.');
  if (flags.last !== undefined && !/^[1-9]\d{0,5}$/.test(flags.last)) throw new UsageError('--last needs a number of migrations, for example --last 1.');
  if (flags.only === '-' && process.stdin.isTTY) throw new UsageError('Pipe the list of changed files into the command.');
  const only = flags.only === undefined ? undefined : flags.only === '-' ? await readStdin() : readSqlFile(flags.only);
  const { dialect, sets, unknown, notes } = readProject(directory, wanted, {
    ...(only !== undefined ? { only } : {}),
    ...(flags.last !== undefined ? { last: Number(flags.last) } : {}),
  });
  checkVersion(dialect, version);
  for (const note of notes) process.stderr.write(`${defuse(note)}\n`);
  if (sets.length + unknown.length === 0) process.stderr.write('The list for --only names no migration, so there is nothing to check.\n');
  // The configuration does not change how a tool runs its own migrations.
  const { singleTransaction: _, ...rest } = options;
  const own = flags.singleTransaction === undefined ? rest : options;
  const results = await withEngine(async (engine) => {
    const all: FileResult[] = [];
    for (const { set, files } of sets) all.push(...(await lintHistory(engine, files, { ...own, dialect, runner: set.runner })));
    return all;
  });
  for (const file of unknown) {
    const diagnostics = [notChecked('It looks like a migration, but it is not part of the ones that were found. Pass its directory to the check command, or the file to the lint command.')];
    results.push({ file, dialect, version: results[0]?.version ?? resolveVersion(dialect, version).text, statements: 0, verdict: 'unsafe', diagnostics, ignored: [] });
  }
  return report(results, flags, failOn);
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
  if (argv.length === 3 && argv[2] === '--tool-version') {
    await write(`${pkg.version}\n`);
    return exit;
  }
  // An empty variable in "--version $DB_VERSION" ends here too. That must not pass as a check without findings.
  if (argv.length === 3 && argv[2] === '--version') {
    await write(`${pkg.version}\n`);
    process.stderr.write('lock-lint: This is the version of the tool, and no SQL was checked. To check, add the version of the database server, for example --version 8.0.36.\n');
    return EXIT.usage;
  }
  const program = new Command('lock-lint')
    .description('Finds SQL migrations that lock or rewrite tables in MySQL 8 and PostgreSQL.')
    .option('--tool-version', 'print the version of this tool')
    .exitOverride();
  const withLintOptions = (command: Command): Command =>
    command
      .option('--version <version>', 'version of the database server, for example 8.0.28 or 15')
      .option('--mode <mode>', 'migration, or query to skip rules about how a migration runs', 'migration')
      .option('--fail-on <severity>', 'exit with 1 at this severity: error, warning, info or never (default: error)')
      .option('-f, --format <format>', 'text, json or sarif', 'text')
      .option('-c, --config <path>', 'configuration file (default: nearest .locklintrc.json)')
      .option('--single-transaction', 'the migration tool runs each file in one transaction (PostgreSQL)')
      .option('--no-single-transaction', 'the SQL is run outside of a transaction, for example by hand (PostgreSQL)')
      .option('--placeholder <name=value>', 'value for ${name} in the SQL, can be repeated', (value, all: string[]) => [...all, value], [] as string[])
      .option('--no-color', 'plain text output');
  withLintOptions(
    program
      .command('check', { isDefault: true })
      .description('find and check the migrations of Prisma and Drizzle in a project')
      .argument('[directory]', 'where to search', '.')
      .option('-d, --dialect <name>', 'mysql or postgres (default: what the migrations say)')
      .option('--only <file>', 'report only the migrations in this list of changed files, "-" for stdin (output of git diff --name-only)')
      .option('--last <n>', 'report only the newest n migrations'),
  ).action(async (directory: string, flags: CheckFlags) => {
    exit = await runCheck(directory, flags);
  });
  withLintOptions(
    program
      .command('lint')
      .description('check files, directories or stdin')
      .argument('[paths...]', 'SQL files or directories, "-" or nothing for stdin')
      .option('-d, --dialect <name>', 'mysql or postgres')
      .option('--history <dir>', 'migration directory whose earlier files are read first, but not reported'),
  ).action(async (paths: string[], flags: LintFlags & { history?: string }) => {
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
    const message = e instanceof UsageError || e instanceof LintFailure ? e.message : 'Internal error. The SQL was not checked.';
    process.stderr.write(`lock-lint: ${message}\n`);
    process.exitCode = EXIT.usage;
  }
}
