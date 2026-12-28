import { RUN_SQL, ruleCatalog, worstVerdict, type Diagnostic, type Dialect, type LintResult } from 'sql-migration-lock-lint-core';
import pkg from '../package.json' with { type: 'json' };

export interface FileResult extends LintResult {
  file: string;
}

export type Format = 'text' | 'json' | 'sarif';

export function format(results: FileResult[], kind: Format, color: boolean): string {
  if (kind === 'text') return defuse(toText(results, color));
  return `${JSON.stringify(kind === 'json' ? toJson(results) : toSarif(results), null, 2).replaceAll('##[', '##\\u005b')}\n`;
}

/** GitHub Actions reads "##[name]" as a command, anywhere in a line of the log. */
export function defuse(text: string): string {
  return text.replaceAll('##[', '# #[');
}

function count(results: FileResult[], severity: Diagnostic['severity']): number {
  return results.reduce((n, r) => n + r.diagnostics.filter((d) => d.severity === severity).length, 0);
}

function toJson(results: FileResult[]): object {
  return {
    tool: 'sql-migration-lock-lint',
    toolVersion: pkg.version,
    // Without any file there is nothing that could be safe.
    summary: { verdict: results.length === 0 ? null : worstVerdict(results.map((r) => r.verdict)), files: results.length, error: count(results, 'error'), warning: count(results, 'warning'), info: count(results, 'info') },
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
        ...(d.alsoLines ? [`  ${paint(2, 'also')} on line${d.alsoLines.length === 1 ? '' : 's'} ${d.alsoLines.join(', ')}`] : []),
        ...once('lock', d.lockImpact.summary),
        ...once('fix ', d.safeRewriteGuide.summary),
        ...d.safeRewriteGuide.steps.filter((s) => s !== RUN_SQL).flatMap((s) => once('   -', s)),
        ...(d.safeRewriteGuide.sql?.split('\n').map((l) => `       ${paint(32, l)}`) ?? []),
        ...(d.safeRewriteGuide.template ? [`  ${paint(2, 'template, fill in every <...> first:')}`].concat(d.safeRewriteGuide.template.split('\n').map((l) => `       ${paint(33, l)}`)) : []),
        '',
      );
    }
  }
  const files = results.length;
  if (files === 0) return 'Nothing to check.\n';
  const statements = results.reduce((n, r) => n + r.statements, 0);
  const [errors, warnings, infos] = [count(results, 'error'), count(results, 'warning'), count(results, 'info')];
  const checked = `${files} file${files === 1 ? '' : 's'}, ${statements} statement${statements === 1 ? '' : 's'} checked`;
  const ignored = results.flatMap((r) => r.ignored.map((i) => `${r.file}:${i.line} ${i.ruleId}`));
  if (ignored.length > 0) {
    const shown = ignored.slice(0, 20).join(', ');
    out.push(`${ignored.length} finding${ignored.length === 1 ? '' : 's'} hidden by comments: ${shown}${ignored.length > 20 ? ', ...' : ''}`);
  }
  out.push(
    errors + warnings + infos === 0
      ? `${paint(32, 'No problems found')} (${checked})`
      : `${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}${infos ? `, ${infos} info` : ''} (${checked})`,
    `Verdict: ${worstVerdict(results.map((r) => r.verdict))}`,
  );
  return `${out.join('\n')}\n`;
}

/** SARIF viewers turn [text](url) in a message into a link, and names come from the SQL. */
const escapeLinks = (text: string): string => text.replace(/[\\[\]]/g, '\\$&');

/** Viewers mark lines, so a finding that stands for several lines is written out again. */
function onEveryLine(d: Diagnostic): Diagnostic[] {
  const others = d.alsoLines ?? [];
  return [d, ...others.map((line) => ({ ...d, line, column: 1, endLine: line, endColumn: 1 }))];
}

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
          r.diagnostics.flatMap(onEveryLine).map((d) => ({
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
