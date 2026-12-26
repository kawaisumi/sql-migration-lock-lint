import type { Diagnostic } from 'sql-migration-lock-lint-core';

/** Structural subset of vscode.Diagnostic, so this mapping stays testable without the editor. */
export interface EditorDiagnostic {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  message: string;
  code: string;
  source: 'sql-migration-lock-lint';
  /** vscode.DiagnosticSeverity: Error 0, Warning 1, Information 2. */
  severity: 0 | 1 | 2;
}

const SEVERITY = { error: 0, warning: 1, info: 2 } as const;

/** Core positions are 1-based, VS Code positions are 0-based. */
export function toEditorDiagnostic(d: Diagnostic): EditorDiagnostic {
  const start = { line: d.line - 1, character: d.column - 1 };
  return {
    range: { start, end: { line: d.endLine - 1, character: d.endColumn - 1 } },
    message: `${d.message}\n${d.safeRewriteGuide.summary}`,
    code: d.ruleId,
    source: 'sql-migration-lock-lint',
    severity: SEVERITY[d.severity],
  };
}
