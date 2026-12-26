import type { Comment } from './parser/lexer.js';
import { RULE_IDS } from './rules/index.js';

export interface Directive {
  rules: string[];
  /** 0-based line the directive applies to. */
  targetLine: number;
}

export interface SuppressionProblem {
  offset: number;
  end: number;
  message: string;
}

const DIRECTIVE = /^\s*(?:lock-lint-ignore|lock-lint-disable-next-line)\b([^]*)$/;

/**
 * "-- lock-lint-ignore rule-a, rule-b: reason"
 * On its own line it applies to the next line with SQL, after SQL to that line.
 * When a statement starts on the target line, the whole statement is covered.
 */
export function collectDirectives(
  comments: Comment[],
  lineOf: (offset: number) => number,
  /** Sorted 0-based lines that contain SQL. */
  codeLines: number[],
): { directives: Directive[]; problems: SuppressionProblem[] } {
  const directives: Directive[] = [];
  const problems: SuppressionProblem[] = [];
  const known = new Set(RULE_IDS);
  const codeLineSet = new Set(codeLines);

  for (const comment of comments) {
    const m = DIRECTIVE.exec(comment.text);
    if (!m) continue;
    const list = m[1]!.split(':', 1)[0]!;
    const rules = list.split(/[\s,]+/).filter(Boolean);
    if (rules.length === 0 || rules.some((r) => !known.has(r))) {
      problems.push({
        offset: comment.start,
        end: comment.end,
        message:
          rules.length === 0
            ? 'An ignore comment must name the rules it applies to.'
            : 'An ignore comment names a rule that does not exist. Put a colon before the reason.',
      });
    }
    const valid = rules.filter((r) => known.has(r));
    if (valid.length === 0) continue;
    const line = lineOf(comment.start);
    const nextLine = comment.text.trimStart().startsWith('lock-lint-disable-next-line');
    const target = !nextLine && codeLineSet.has(line) ? line : firstAfter(codeLines, line);
    if (target !== undefined) directives.push({ rules: valid, targetLine: target });
  }
  return { directives, problems };
}

function firstAfter(sorted: number[], line: number): number | undefined {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid]! > line) high = mid;
    else low = mid + 1;
  }
  return sorted[low];
}
