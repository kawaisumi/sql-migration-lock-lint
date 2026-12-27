import { lint } from './engine.js';
import { SchemaHistory } from './history.js';
import type { LintOptions, LintResult } from './types.js';

export interface SourceFile {
  name: string;
  sql: string;
  /** Only read for what it says about the schema. */
  historyOnly?: boolean;
  /** Set when it is known. Otherwise the name decides. */
  isDown?: boolean;
}

/** "Down" migrations undo another file. Replaying them in order would describe a schema that never exists. */
const DOWN = /(?:^|[/\\._-])down\.sql$|(?:^|[/\\])down[/\\][^/\\]*$/i;

/** Lints the ordered files of one migration history. Returns one result per file that is not historyOnly. */
export function lintFiles(files: SourceFile[], options: Omit<LintOptions, 'history'>, onProgress?: (done: number) => void): LintResult[] {
  const history = new SchemaHistory();
  const results: LintResult[] = [];
  files.forEach((file, i) => {
    const isDown = file.isDown ?? DOWN.test(file.name);
    const result = lint(file.sql, { ...options, isDown, history: isDown ? new SchemaHistory() : history });
    if (!file.historyOnly) results.push(result);
    onProgress?.(i + 1);
  });
  return results;
}
