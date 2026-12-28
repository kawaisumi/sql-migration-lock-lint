import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { notChecked, ruleCatalog, worstVerdict, type Diagnostic, type Dialect, type LintOptions, type LintResult } from 'sql-migration-lock-lint-core';
import { applicableRuns, CONFIG_NAME, finishResult, lintAsRun, LintFailure, type Config, type EngineHost, type LintRequest, type RunBy } from 'sql-migration-lock-lint-core/node';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { MAX_FILE_BYTES, Project } from './project-files.js';

/** Keeps one bad file from filling the context window of the client. */
const MAX_DIAGNOSTICS = 50;
const MAX_LISTED = 20;

const dialect = z.enum(['mysql', 'postgres', 'postgresql', 'pg']).describe('Database of the SQL. postgresql and pg mean postgres.');
const optionalDialect = dialect.optional().describe('Database of the SQL. Default: the dialect in .locklintrc.json, or the one that the Prisma or Drizzle migrations of the project are for.');
const version = z
  .string()
  .max(40)
  .optional()
  .describe('Server version, for example "8.0.28" or "15". Default: the version in .locklintrc.json, or the oldest supported one.');
const detail = z
  .enum(['compact', 'full'])
  .optional()
  .describe('"compact" (default) gives an explanation only with the first finding that needs it. "full" repeats it every time.');

const singleTransaction = z
  .boolean()
  .optional()
  .describe('PostgreSQL: true when the migration tool runs each file in one transaction without BEGIN in the file, as most tools do. Known for Prisma and Drizzle. false for SQL that a person runs by hand outside of a transaction.');
const placeholders = z.record(z.string(), z.string()).optional().describe('Values for ${name} in the SQL, as Flyway uses it');

const toDialect = (name: z.infer<typeof dialect>): Dialect => (name === 'mysql' ? 'mysql' : 'postgres');

const diagnostic = z.object({
  file: z.string().optional().describe('Only when a directory was checked'),
  ruleId: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  line: z.number().int(),
  column: z.number().int(),
  message: z.string(),
  acknowledged: z.literal(true).optional().describe('The SQL itself accepts this effect. Nothing to fix, but tell the user.'),
  alsoLines: z.array(z.number().int()).optional().describe('Further lines with the same finding'),
  reason: z.string().optional(),
  lockImpact: z.object({
    level: z.string(),
    blocksReads: z.boolean(),
    blocksWrites: z.boolean(),
    tableRewrite: z.union([z.boolean(), z.literal('possible')]),
    summary: z.string().optional(),
  }),
  safeRewriteGuide: z.object({
    summary: z.string().optional(),
    steps: z.array(z.string()).optional(),
    sql: z.string().optional().describe('Complete SQL that can run as it is'),
    template: z.string().optional().describe('SQL with <placeholders>. It fails until every one is replaced.'),
  }),
});

const lintOutput = {
  verdict: z
    .enum(['safe', 'acknowledged', 'unchecked', 'unsafe'])
    .describe('unsafe: at least one error or warning. unchecked: nothing found, but some statements have no rule. acknowledged: nothing left to fix, but a clause or an ignore comment accepts an effect that the user has to know about. safe: everything was checked, at most hints are left.'),
  safe: z.boolean().describe('True only for the verdict "safe"'),
  file: z.string().optional(),
  filesChecked: z.number().int().optional(),
  migrations: z.array(z.object({ tool: z.string(), directory: z.string() })).optional().describe('Generated migrations that were recognized'),
  migrationsLeftOut: z.number().int().optional().describe('More directories that were checked as well'),
  runBy: z.array(z.string()).optional().describe('The project uses these tools, so the SQL was checked the way they run it, which often is one transaction. For SQL that is run by hand instead, pass singleTransaction: false.'),
  skipped: z.array(z.string()).optional().describe('What was found but not checked, or is not known'),
  config: z.object({ file: z.string(), rulesOff: z.array(z.string()).optional() }).optional().describe('Configuration file that was used, and the rules that it switches off'),
  dialect: z.string(),
  version: z.string(),
  statements: z.number().int(),
  totalDiagnostics: z.number().int(),
  diagnostics: z.array(diagnostic),
  ignored: z
    .array(z.object({ file: z.string().optional(), ruleId: z.string(), line: z.number().int(), message: z.string() }))
    .optional()
    .describe('Findings that ignore comments hide'),
};

type Shown = z.infer<typeof diagnostic>;

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

interface Report {
  results: { file?: string; result: LintResult }[];
  /** Name of the one file that was asked for. */
  file?: string;
  detail: 'compact' | 'full';
  config?: Config | undefined;
  migrations?: { tool: string; directory: string }[];
  runs?: RunBy[][];
  skipped?: string[];
}

const RANK = { error: 0, warning: 1, info: 2 } as const;

function toResult({ results, file, detail, config, migrations, runs = [], skipped = [] }: Report): CallToolResult {
  const all = results.flatMap(({ file: name, result }) => result.diagnostics.map((d) => ({ name, d })));
  let kept = all;
  if (all.length > MAX_DIAGNOSTICS) {
    // The worst ones, still in the order of the file.
    const worst = all.map((x, i) => ({ x, i })).sort((a, b) => RANK[a.x.d.severity] - RANK[b.x.d.severity] || a.i - b.i);
    kept = worst.slice(0, MAX_DIAGNOSTICS).sort((a, b) => a.i - b.i).map(({ x }) => x);
  }
  const seen = new Set<string>();
  const verdict = worstVerdict(results.map(({ result }) => result.verdict));
  const ignored = results.flatMap(({ file: name, result }) => result.ignored.map((i) => ({ ...(name !== undefined ? { file: name } : {}), ...i })));
  const first = results[0]!.result;
  const runBy = first.dialect === 'postgres' ? [...new Set(runs.flatMap((r) => r.map((x) => x.tool)))] : [];
  const rulesOff = Object.entries(config?.rules ?? {}).flatMap(([id, setting]) => ((Array.isArray(setting) ? setting[0] : setting) === 'off' ? [id] : []));
  const structuredContent = {
    verdict,
    safe: verdict === 'safe',
    ...(file !== undefined ? { file } : results[0]!.file !== undefined ? { filesChecked: results.length } : {}),
    ...(migrations ? { migrations: migrations.slice(0, MAX_LISTED), ...(migrations.length > MAX_LISTED ? { migrationsLeftOut: migrations.length - MAX_LISTED } : {}) } : {}),
    ...(runBy.length > 0 ? { runBy } : {}),
    ...(skipped.length > 0 ? { skipped: skipped.slice(0, MAX_LISTED) } : {}),
    ...(config ? { config: { file: CONFIG_NAME, ...(rulesOff.length > 0 ? { rulesOff } : {}) } } : {}),
    dialect: first.dialect,
    version: first.version,
    statements: results.reduce((n, { result }) => n + result.statements, 0),
    totalDiagnostics: all.length,
    diagnostics: kept.map(({ name, d }) => show(d, name, detail === 'compact' ? seen : undefined)),
    ...(ignored.length > 0 ? { ignored: ignored.slice(0, MAX_DIAGNOSTICS) } : {}),
  };
  return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
}

/** seen: explanations that an earlier finding already carries, and that are left out. */
function show({ endLine: _l, endColumn: _c, reason, lockImpact, safeRewriteGuide, ...d }: Diagnostic, file: string | undefined, seen?: Set<string>): Shown {
  const isNew = (text: string): boolean => {
    if (!seen) return true;
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  };
  const { summary: lock, ...impact } = lockImpact;
  const { summary, steps, ...sql } = safeRewriteGuide;
  const newSteps = steps.filter(isNew);
  return {
    ...(file !== undefined ? { file } : {}),
    ...d,
    ...(isNew(reason) ? { reason } : {}),
    lockImpact: { ...impact, ...(isNew(lock) ? { summary: lock } : {}) },
    safeRewriteGuide: { ...(isNew(summary) ? { summary } : {}), ...(newSteps.length > 0 ? { steps: newSteps } : {}), ...sql },
  };
}

interface OptionInput {
  dialect?: z.infer<typeof dialect> | undefined;
  version?: string | undefined;
  mode?: LintOptions['mode'] | undefined;
  singleTransaction?: boolean | undefined;
  placeholders?: Record<string, string> | undefined;
}

/** What the call says wins over the configuration of the project. */
function lintOptions(input: OptionInput, config: Config | undefined, dialect: Dialect): Omit<LintOptions, 'history'> {
  // A version of the other database says nothing about this one.
  const version = input.version ?? (config?.dialect === undefined || config.dialect === dialect ? config?.version : undefined);
  const singleTransaction = input.singleTransaction ?? config?.singleTransaction;
  return {
    dialect,
    placeholders: { ...config?.placeholders, ...input.placeholders },
    ...(version !== undefined ? { version } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(singleTransaction !== undefined ? { singleTransaction } : {}),
    ...(config?.rules ? { rules: config.rules } : {}),
  };
}

async function guarded(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (e) {
    const text = e instanceof LintFailure ? e.message : 'Internal error. The SQL was not checked.';
    return { isError: true, content: [{ type: 'text', text }] };
  }
}

export function createServer(engine: EngineHost, root: string): McpServer {
  const project = new Project(root);
  const wantedDialect = (input: OptionInput, config: Config | undefined): Dialect | undefined => (input.dialect ? toDialect(input.dialect) : config?.dialect);
  const needDialect = (wanted: Dialect | undefined): Dialect => {
    const dialect = wanted ?? project.detectDialect();
    if (!dialect) throw new LintFailure(`Pass dialect: mysql or postgres. Neither ${CONFIG_NAME} nor the migrations of the project say it.`);
    return dialect;
  };
  /** names: of the files that are reported. byCall: singleTransaction is an argument, not only in the configuration. */
  const lintPlain = async (request: LintRequest, names: (string | undefined)[], byCall: boolean): Promise<{ linted: LintResult[]; runs: RunBy[][]; skipped: string[] }> => {
    const { dialect, mode, singleTransaction } = request.options;
    const setting = byCall || mode === 'query' ? 'call' : singleTransaction !== undefined ? 'configuration' : undefined;
    const found = setting === 'call' ? { runs: names.map(() => []) } : project.runsOf(dialect, names);
    const runs = found.runs.map((r) => applicableRuns(r, setting));
    const skipped = found.failure === undefined ? [] : [`The search for Prisma and Drizzle failed, so the SQL was checked as if either could run it. ${found.failure}`];
    return { linted: await lintAsRun(engine, request, runs), runs, skipped };
  };
  const server = new McpServer(
    { name: 'sql-migration-lock-lint', version: pkg.version },
    {
      instructions:
        'Deterministic checks for SQL migrations. Call lint_sql or lint_migration_file after you write or change SQL for MySQL 8 or PostgreSQL. Pass the real server version unless .locklintrc.json has it: many results depend on it. ' +
        'Fix every error and look at every warning, then check again. safeRewriteGuide.sql can run as it is. safeRewriteGuide.template has <placeholders> that you must fill in from the real schema, never with made-up values. ' +
        'String literals of the input are never repeated: when a guide says to keep the statement, keep your own text. ' +
        'Stop when verdict is "safe". With "acknowledged" there is nothing left to fix either, but tell the user which effects (acknowledged, ignored) the SQL accepts. With "unchecked", tell the user which statements nobody checked. ' +
        'Never add an ignore comment or a blocking ALGORITHM or LOCK clause on your own to reach a better verdict: that is for the user to decide.',
    },
  );

  server.registerTool(
    'lint_sql',
    {
      title: 'Lint SQL',
      description:
        'Check SQL for table locks, table rewrites and risky queries on MySQL 8 or PostgreSQL. Returns findings with the lock impact and a concrete safe rewrite.',
      inputSchema: {
        sql: z.string().min(1).max(1_000_000).describe('One or more SQL statements'),
        dialect: optionalDialect,
        version,
        mode: z
          .enum(['migration', 'query'])
          .optional()
          .describe('"query" skips rules about how a migration is run. Default: migration'),
        singleTransaction,
        placeholders,
        detail,
      },
      outputSchema: lintOutput,
      annotations,
    },
    ({ sql, detail = 'compact', ...input }) =>
      guarded(async () => {
        const config = project.config();
        const options = lintOptions(input, config, needDialect(wantedDialect(input, config)));
        const { linted, runs, skipped } = await lintPlain({ files: [{ name: 'input.sql', sql }], options }, [undefined], input.singleTransaction !== undefined);
        return toResult({ results: [{ result: linted[0]! }], detail, config, runs, skipped });
      }),
  );

  server.registerTool(
    'lint_migration_file',
    {
      title: 'Lint migration files',
      description: `Check migration files inside the project. Without path it finds the migrations that Prisma and Drizzle generated, in any place, and knows their database and how they are run. With path: a file, or a directory with plain .sql files. Earlier files make the answers about later ones more precise. Up to ${MAX_FILE_BYTES / 1_000_000} MB per file.`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe('Path of the .sql file (Prisma 8: ops.json) or directory, relative to the project directory. Default: all migrations of Prisma and Drizzle'),
        last: z.number().int().min(1).max(100_000).optional().describe('Prisma and Drizzle: report only the newest n migrations. The older ones are still read for the table definitions. Use 1 after you generate one.'),
        historyDir: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe('Directory with all migrations. Its files before path are read for the table definitions, but not reported. Not needed for Prisma and Drizzle.'),
        dialect: optionalDialect,
        version,
        singleTransaction,
        placeholders,
        detail,
      },
      outputSchema: lintOutput,
      annotations,
    },
    ({ path, last, historyDir, detail = 'compact', ...input }) =>
      guarded(async () => {
        const config = project.config();
        const wanted = wantedDialect(input, config);
        const generated = historyDir === undefined ? project.readGenerated(path, wanted, last) : undefined;
        if (generated) {
          // The configuration does not change how a tool runs its own migrations.
          const { singleTransaction: _, ...rest } = lintOptions(input, config, generated.dialect);
          const options = { ...rest, ...(input.singleTransaction !== undefined ? { singleTransaction: input.singleTransaction } : {}) };
          const results: Report['results'] = [];
          for (const { set, files } of generated.sets) {
            const linted = await engine.lint({ files: files.map(({ lines: _l, problems: _p, ...f }) => f), options: { ...options, runner: set.runner } });
            const reported = files.filter((f) => !f.historyOnly);
            linted.forEach((result, i) => results.push({ file: reported[i]!.name, result: finishResult(result, reported[i]!) }));
          }
          const migrations = generated.sets.map(({ set, directory }) => ({ tool: set.tool, directory }));
          return toResult({ results, detail, config, migrations, skipped: generated.skipped });
        }
        if (path === undefined) throw new LintFailure('historyDir needs a path.');
        if (last !== undefined) throw new LintFailure('last works with the migrations of Prisma and Drizzle only.');
        const { isDirectory, files, links } = project.read(path);
        const earlier = historyDir === undefined ? [] : project.readEarlier(historyDir, path);
        const options = lintOptions(input, config, needDialect(wanted));
        const { linted, runs, skipped } = await lintPlain({ files: [...earlier.map((f) => ({ ...f, historyOnly: true })), ...files], options }, files.map((f) => f.name), input.singleTransaction !== undefined);
        if (!isDirectory) return toResult({ results: [{ result: linted[0]! }], file: files[0]!.name, detail, config, runs, skipped });
        const missed = links.map((file) => ({
          file,
          result: {
            ...linted[0]!,
            statements: 0,
            verdict: 'unsafe' as const,
            diagnostics: [notChecked('Symbolic links are not followed.')],
            ignored: [],
          },
        }));
        return toResult({ results: [...linted.map((result, i) => ({ file: files[i]!.name, result })), ...missed], detail, config, runs, skipped });
      }),
  );

  server.registerTool(
    'explain_rule',
    {
      title: 'Explain a rule',
      description: 'Locking background, version differences and a safe template for one rule, instead of guessing.',
      inputSchema: { ruleId: z.string().max(100).describe('For example pg/require-concurrent-index'), dialect },
      annotations,
    },
    ({ ruleId, dialect: name }) =>
      guarded(async () => {
        const dialect = toDialect(name);
        const rule = ruleCatalog.find((r) => r.id === ruleId);
        const doc = rule?.docs[dialect];
        if (!rule || !doc) {
          const ids = ruleCatalog.filter((r) => r.docs[dialect]).map((r) => r.id);
          throw new LintFailure(`No such rule for ${dialect}. Available: ${ids.join(', ')}`);
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ruleId: rule.id, severity: rule.severity, dialect, ...doc }) }] };
      }),
  );
  return server;
}
