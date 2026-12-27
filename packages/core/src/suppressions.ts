import type { Comment, RawStatement } from './parser/lexer.js';
import { RULE_IDS } from './rules/index.js';

export interface Directive {
  rules: string[];
  statement: RawStatement;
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
 * It never covers more than one statement: with several on a line, a comment
 * after them belongs to the last one, a comment above them to the first one.
 */
export function collectDirectives(
  comments: Comment[],
  lineOf: (offset: number) => number,
  statements: RawStatement[],
): { directives: Directive[]; problems: SuppressionProblem[] } {
  const directives: Directive[] = [];
  const problems: SuppressionProblem[] = [];
  const known = new Set(RULE_IDS);
  // First and last statement per line of SQL.
  const lines = new Map<number, { first: RawStatement; last: RawStatement }>();
  for (const s of statements) {
    let seen = -1;
    for (const t of s.tokens) {
      const line = lineOf(t.start);
      if (line === seen) continue;
      seen = line;
      const entry = lines.get(line);
      if (entry) entry.last = s;
      else lines.set(line, { first: s, last: s });
    }
  }
  const codeLines = [...lines.keys()].sort((a, b) => a - b);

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
    const sameLine = nextLine ? undefined : lines.get(line);
    if (sameLine) {
      // A comment in front of the last statement of the line belongs to the one before it.
      const statement = sameLine.last.start < comment.start ? sameLine.last : sameLine.first;
      directives.push({ rules: valid, statement, targetLine: line });
      continue;
    }
    const target = firstAfter(codeLines, line);
    if (target !== undefined) directives.push({ rules: valid, statement: lines.get(target)!.first, targetLine: target });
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
