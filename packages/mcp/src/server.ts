import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { notChecked, ruleCatalog, type Diagnostic, type Dialect, type LintResult, type Verdict } from 'sql-migration-lock-lint-core';
import { LintFailure, type EngineHost } from 'sql-migration-lock-lint-core/node';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { MAX_FILE_BYTES, Project } from './project-files.js';

/** Keeps one bad file from filling the context window of the client. */
const MAX_DIAGNOSTICS = 50;

const dialect = z.enum(['mysql', 'postgres', 'postgresql', 'pg']).describe('Database of the SQL. postgresql and pg mean postgres.');
const version = z
  .string()
  .max(40)
  .optional()
  .describe('Server version, for example "8.0.28" or "15". Without it the oldest supported version is assumed.');
const detail = z
  .enum(['compact', 'full'])
  .optional()
  .describe('"compact" (default) gives an explanation only with the first finding that needs it. "full" repeats it every time.');

const toDialect = (name: z.infer<typeof dialect>): Dialect => (name === 'mysql' ? 'mysql' : 'postgres');

const diagnostic = z.object({
  file: z.string().optional().describe('Only when a directory was checked'),
  ruleId: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  line: z.number().int(),
  column: z.number().int(),
  message: z.string(),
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
    .enum(['safe', 'unchecked', 'unsafe'])
    .describe('unsafe: at least one error or warning. unchecked: nothing found, but some statements have no rule. safe: everything was checked, at most hints are left.'),
  safe: z.boolean().describe('True only for the verdict "safe"'),
  file: z.string().optional(),
  filesChecked: z.number().int().optional(),
  dialect: z.string(),
  version: z.string(),
  statements: z.number().int(),
  totalDiagnostics: z.number().int(),
  diagnostics: z.array(diagnostic),
};

type Shown = z.infer<typeof diagnostic>;

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

interface Report {
  results: { file?: string; result: LintResult }[];
  /** Name of the one file that was asked for. */
  file?: string;
  detail: 'compact' | 'full';
}

const RANK = { error: 0, warning: 1, info: 2 } as const;
const VERDICT_RANK: Record<Verdict, number> = { safe: 0, unchecked: 1, unsafe: 2 };

function toResult({ results, file, detail }: Report): CallToolResult {
  const all = results.flatMap(({ file: name, result }) => result.diagnostics.map((d) => ({ name, d })));
  let kept = all;
  if (all.length > MAX_DIAGNOSTICS) {
    // The worst ones, still in the order of the file.
    const worst = all.map((x, i) => ({ x, i })).sort((a, b) => RANK[a.x.d.severity] - RANK[b.x.d.severity] || a.i - b.i);
    kept = worst.slice(0, MAX_DIAGNOSTICS).sort((a, b) => a.i - b.i).map(({ x }) => x);
  }
  const seen = new Set<string>();
  const verdict = results.reduce<Verdict>((v, { result }) => (VERDICT_RANK[result.verdict] > VERDICT_RANK[v] ? result.verdict : v), 'safe');
  const first = results[0]!.result;
  const structuredContent = {
    verdict,
    safe: verdict === 'safe',
    ...(file !== undefined ? { file } : results[0]!.file !== undefined ? { filesChecked: results.length } : {}),
    dialect: first.dialect,
    version: first.version,
    statements: results.reduce((n, { result }) => n + result.statements, 0),
    totalDiagnostics: all.length,
    diagnostics: kept.map(({ name, d }) => show(d, name, detail === 'compact' ? seen : undefined)),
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
  const server = new McpServer(
    { name: 'sql-migration-lock-lint', version: pkg.version },
    {
      instructions:
        'Deterministic checks for SQL migrations. Call lint_sql or lint_migration_file after you write or change SQL for MySQL 8 or PostgreSQL. Pass the real server version: many results depend on it. ' +
        'Fix every error and look at every warning, then check again. safeRewriteGuide.sql can run as it is. safeRewriteGuide.template has <placeholders> that you must fill in from the real schema, never with made-up values. ' +
        'String literals of the input are never repeated: when a guide says to keep the statement, keep your own text. ' +
        'Stop when verdict is "safe". With "unchecked" there is nothing left to fix: tell the user which statements (UNCHECKED_STATEMENT) nobody checked.',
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
        dialect,
        version,
        mode: z
          .enum(['migration', 'query'])
          .optional()
          .describe('"query" skips rules about how a migration is run. Default: migration'),
        detail,
      },
      outputSchema: lintOutput,
      annotations,
    },
    ({ sql, dialect, version, mode, detail = 'compact' }) =>
      guarded(async () => {
        const options = { dialect: toDialect(dialect), ...(version !== undefined ? { version } : {}), ...(mode ? { mode } : {}) };
        const [result] = await engine.lint({ files: [{ name: 'input.sql', sql }], options });
        return toResult({ results: [{ result: result! }], detail });
      }),
  );

  server.registerTool(
    'lint_migration_file',
    {
      title: 'Lint a migration file or directory',
      description: `Check a .sql migration file inside the project, or all of them in a directory (plain SQL, or files generated by Prisma, Drizzle, Knex and similar tools). Files of a directory are read in natural order, and what earlier ones create makes the later answers more precise. Up to ${MAX_FILE_BYTES / 1_000_000} MB per file.`,
      inputSchema: {
        path: z.string().min(1).max(4096).describe('Path of the .sql file or directory, relative to the project directory'),
        historyDir: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe('Directory with all migrations. Its files before path are read for the table definitions, but not reported. Gives precise answers for a single new file.'),
        dialect,
        version,
        detail,
      },
      outputSchema: lintOutput,
      annotations,
    },
    ({ path, historyDir, dialect, version, detail = 'compact' }) =>
      guarded(async () => {
        const { isDirectory, files, links } = project.read(path);
        const earlier = historyDir === undefined ? [] : project.readEarlier(historyDir, path);
        const options = { dialect: toDialect(dialect), ...(version !== undefined ? { version } : {}) };
        const linted = await engine.lint({ files: [...earlier.map((f) => ({ ...f, historyOnly: true })), ...files], options });
        if (!isDirectory) return toResult({ results: [{ result: linted[0]! }], file: files[0]!.name, detail });
        const missed = links.map((file) => ({
          file,
          result: {
            ...linted[0]!,
            statements: 0,
            verdict: 'unsafe' as const,
            diagnostics: [notChecked('Symbolic links that leave the directory are not followed.')],
          },
        }));
        return toResult({ results: [...linted.map((result, i) => ({ file: files[i]!.name, result })), ...missed], detail });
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
