const NAME = /^[\w.:-]{1,100}$/;
const PLACEHOLDER = /\$\{([\w.:-]{1,100})\}/g;
const MAX_VALUE_LENGTH = 10_000;

/** Throws on names and values that could not have been meant. */
export function validatePlaceholders(values: unknown): Map<string, string> {
  if (values === undefined) return new Map();
  if (typeof values !== 'object' || values === null || Array.isArray(values)) throw new Error('placeholders must be an object of names and values.');
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(values)) {
    if (!NAME.test(name)) throw new Error('A placeholder name may only contain letters, digits, "_", ".", ":" and "-".');
    if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) {
      throw new Error(`The value of a placeholder must be a string of at most ${MAX_VALUE_LENGTH} characters.`);
    }
    out.set(name, value);
  }
  return out;
}

/** The first ${name} in the text. */
export function findPlaceholder(text: string): string | undefined {
  return text.match(PLACEHOLDER)?.[0];
}

export interface Expanded {
  sql: string;
  /** Offset in the text that was given, for an offset in sql. */
  original(offset: number): number;
}

/** Replaces ${name} everywhere, also in strings and comments, as Flyway does. */
export function expandPlaceholders(text: string, values: Map<string, string>, maxLength: number): Expanded {
  const same: Expanded = { sql: text, original: (offset) => offset };
  if (values.size === 0) return same;
  /** Start of each value in sql, its length, and the start and length of ${name} in text. */
  const spans: { at: number; length: number; from: number; fromLength: number }[] = [];
  let sql = '';
  let last = 0;
  for (const m of text.matchAll(PLACEHOLDER)) {
    const value = values.get(m[1]!);
    if (value === undefined) continue;
    sql += text.slice(last, m.index);
    spans.push({ at: sql.length, length: value.length, from: m.index, fromLength: m[0].length });
    sql += value;
    last = m.index + m[0].length;
    if (sql.length > maxLength) throw new Error(`The input is larger than ${maxLength} characters.`);
  }
  if (spans.length === 0) return same;
  return {
    sql: sql + text.slice(last),
    original(offset) {
      let low = 0;
      let high = spans.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (spans[mid]!.at <= offset) low = mid + 1;
        else high = mid;
      }
      const span = spans[low - 1];
      if (!span) return offset;
      return offset < span.at + span.length ? span.from : offset - span.at - span.length + span.from + span.fromLength;
    },
  };
}
