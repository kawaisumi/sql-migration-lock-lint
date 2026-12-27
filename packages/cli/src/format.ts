import { ruleCatalog, type Diagnostic, type Dialect, type LintResult } from 'sql-migration-lock-lint-core';
import pkg from '../package.json' with { type: 'json' };

export interface FileResult extends LintResult {
  file: string;
}

export type Format = 'text' | 'json' | 'sarif';

export function format(results: FileResult[], kind: Format, color: boolean): string {
  if (kind === 'json') return `${JSON.stringify(toJson(results), null, 2)}\n`;
  if (kind === 'sarif') return `${JSON.stringify(toSarif(results), null, 2)}\n`;
  return toText(results, color);
}

function count(results: FileResult[], severity: Diagnostic['severity']): number {
  return results.reduce((n, r) => n + r.diagnostics.filter((d) => d.severity === severity).length, 0);
}

function toJson(results: FileResult[]): object {
  return {
    tool: 'sql-migration-lock-lint',
    toolVersion: pkg.version,
    summary: { files: results.length, error: count(results, 'error'), warning: count(results, 'warning'), info: count(results, 'info') },
    results,
  };
}

function toText(results: FileResult[], color: boolean): string {
  const paint = (code: number, s: string): string => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const severityColor = { error: 31, warning: 33, info: 36 } as const;
  const out: string[] = [];
  // Most findings of a rule share their explanation, so it is printed once.
  const seen = new Set<string>();
  const once = (label: string, text: string): string[] => {
    if (seen.has(text)) return [];
    seen.add(text);
    return [`  ${paint(2, label)} ${text}`];
  };
  for (const r of results) {
    for (const d of r.diagnostics) {
      out.push(
        `${paint(1, `${r.file}:${d.line}:${d.column}`)}  ${paint(severityColor[d.severity], d.severity)}  ${paint(2, d.ruleId)}`,
        `  ${d.message}`,
        ...once('why ', d.reason),
        ...once('lock', d.lockImpact.summary),
        ...once('fix ', d.safeRewriteGuide.summary),
        // Without SQL to run, the steps are the answer.
        ...(d.safeRewriteGuide.sql ? [] : d.safeRewriteGuide.steps.flatMap((s) => once('   -', s))),
        ...(d.safeRewriteGuide.sql?.split('\n').map((l) => `       ${paint(32, l)}`) ?? []),
        ...(d.safeRewriteGuide.template ? [`  ${paint(2, 'template, fill in every <...> first:')}`].concat(d.safeRewriteGuide.template.split('\n').map((l) => `       ${paint(33, l)}`)) : []),
        '',
      );
    }
  }
  const files = results.length;
  const statements = results.reduce((n, r) => n + r.statements, 0);
  const [errors, warnings, infos] = [count(results, 'error'), count(results, 'warning'), count(results, 'info')];
  const checked = `${files} file${files === 1 ? '' : 's'}, ${statements} statement${statements === 1 ? '' : 's'} checked`;
  out.push(
    errors + warnings + infos === 0
      ? `${paint(32, 'No problems found')} (${checked})`
      : `${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}${infos ? `, ${infos} info` : ''} (${checked})`,
  );
  return `${out.join('\n')}\n`;
}

/** SARIF viewers turn [text](url) in a message into a link, and names come from the SQL. */
const escapeLinks = (text: string): string => text.replace(/[\\[\]]/g, '\\$&');

const SARIF_LEVEL = { error: 'error', warning: 'warning', info: 'note' } as const;

function toSarif(results: FileResult[]): object {
  const dialects = new Set<Dialect>(results.map((r) => r.dialect));
  const rules = ruleCatalog.filter((r) => r.dialects.some((d) => dialects.has(d)));
  const index = new Map(rules.map((r, i) => [r.id, i]));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'sql-migration-lock-lint',
            version: pkg.version,
            informationUri: 'https://github.com/kawaisumi/sql-migration-lock-lint',
            rules: rules.map((r) => {
              const doc = r.docs[r.dialects.find((d) => dialects.has(d))!]!;
              const help = `${doc.why}\n\nUnsafe:\n${doc.unsafe}\n\nSafe:\n${doc.safe}`;
              return {
                id: r.id,
                shortDescription: { text: doc.title },
                fullDescription: { text: doc.why },
                help: {
                  text: help,
                  markdown: `${doc.why}\n\n**Unsafe**\n\`\`\`sql\n${doc.unsafe}\n\`\`\`\n**Safe**\n\`\`\`sql\n${doc.safe}\n\`\`\``,
                },
                defaultConfiguration: { level: SARIF_LEVEL[r.severity] },
              };
            }),
          },
        },
        columnKind: 'utf16CodeUnits',
        results: results.flatMap((r) =>
          r.diagnostics.map((d) => ({
            ruleId: d.ruleId,
            ruleIndex: index.get(d.ruleId),
            level: SARIF_LEVEL[d.severity],
            message: { text: escapeLinks(`${d.message} ${d.lockImpact.summary} Fix: ${d.safeRewriteGuide.summary}`) },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: r.file.split('/').map(encodeURIComponent).join('/') },
                  region: { startLine: d.line, startColumn: d.column, endLine: d.endLine, endColumn: d.endColumn },
                },
              },
            ],
          })),
        ),
      },
    ],
  };
}
