import { namePart } from '../sql-text.js';
import { SqlParseError } from './error.js';
import type { Token } from './lexer.js';

/** Token reader for the hand-written MySQL DDL grammar. Every mismatch throws. */
export class Cursor {
  private at = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly endOffset: number,
  ) {}

  get done(): boolean {
    return this.at >= this.tokens.length;
  }

  get offset(): number {
    return this.tokens[this.at]?.start ?? this.endOffset;
  }

  /** End of the last token read. */
  get previousEnd(): number {
    return this.tokens[this.at - 1]?.end ?? this.offset;
  }

  rest(): Token[] {
    return this.tokens.slice(this.at);
  }

  peek(ahead = 0): Token | undefined {
    return this.tokens[this.at + ahead];
  }

  /** True when the next tokens are exactly these keywords or operators. */
  is(...texts: string[]): boolean {
    return texts.every((text, i) => {
      const t = this.tokens[this.at + i];
      return t !== undefined && (t.type === 'word' || t.type === 'op') && t.text === text;
    });
  }

  eat(...texts: string[]): boolean {
    if (!this.is(...texts)) return false;
    this.at += texts.length;
    return true;
  }

  expect(...texts: string[]): void {
    if (!this.eat(...texts)) this.fail(`Expected ${texts.join(' ')}.`);
  }

  next(): Token {
    const t = this.tokens[this.at];
    if (!t) return this.fail('Statement ends unexpectedly.');
    this.at++;
    return t;
  }

  /** Plain or quoted identifier, unquoted. */
  ident(): string {
    const t = this.next();
    if (t.type === 'quoted') return namePart(t.raw.slice(1, -1).replaceAll('``', '`'));
    if (t.type === 'word') return t.raw;
    this.at--;
    return this.fail('Expected an identifier.');
  }

  /** Possibly schema-qualified name. */
  name(): string {
    const first = this.ident();
    return this.eat('.') ? `${first}.${this.ident()}` : first;
  }

  string(): void {
    if (this.next().type !== 'string') {
      this.at--;
      this.fail('Expected a string.');
    }
  }

  /** Consumes a parenthesized group and returns the tokens inside. */
  group(): Token[] {
    this.expect('(');
    const start = this.at;
    let depth = 1;
    while (depth > 0) {
      const t = this.next();
      if (t.type === 'op' && t.text === '(') depth++;
      else if (t.type === 'op' && t.text === ')') depth--;
    }
    const inner = this.tokens.slice(start, this.at - 1);
    if (inner.length === 0) this.fail('Unexpected empty parentheses.');
    return inner;
  }

  fail(reason: string): never {
    throw new SqlParseError(`${reason} The statement is malformed or uses syntax this linter does not support.`, this.offset);
  }
}

/** Splits on commas that are not inside parentheses. */
export function splitTopLevel(tokens: Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.type === 'op') {
      if (t.text === '(' || t.text === '[') depth++;
      else if (t.text === ')' || t.text === ']') depth--;
      else if (t.text === ',' && depth === 0) {
        parts.push([]);
        continue;
      }
    }
    parts[parts.length - 1]!.push(t);
  }
  return parts;
}
