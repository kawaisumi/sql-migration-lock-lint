import type { Dialect } from '../types.js';
import type { Version } from '../version.js';

export interface Token {
  type: 'word' | 'quoted' | 'string' | 'number' | 'op';
  /** Upper-cased for words, raw source otherwise. */
  text: string;
  raw: string;
  start: number;
  end: number;
}

export interface Comment {
  start: number;
  end: number;
  text: string;
}

export interface RawStatement {
  tokens: Token[];
  start: number;
  end: number;
  /** Set when the statement cannot be tokenized safely. */
  error?: { offset: number; reason: string };
}

export interface LexResult {
  statements: RawStatement[];
  comments: Comment[];
}

/** Deeper nesting is rejected instead of risking a stack overflow in a third-party parser. */
export const MAX_NESTING = 200;

const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD = /[A-Za-z0-9_$\u0080-\uffff]/;
/** Only these separate tokens on the server. A non-breaking space is a letter there. */
const SPACE = /[ \t-\r]/;
const FALSE_SPACE = /[\s\u200b]/;
const trim = (text: string): string => text.replace(/^[ \t-\r]+|[ \t-\r]+$/g, '');

/** Decides which MySQL version comments run. */
export interface Server {
  version: Version;
  /** False when the version is only assumed. */
  given: boolean;
}

const BREAKPOINT = '--> statement-breakpoint';
const AMBIGUOUS = 'Drizzle splits the file at this marker and runs what follows it, and every other tool reads the rest of the line as a comment. End the statement with ";" before the marker, and put nothing else on its line.';

/**
 * What the tool that runs the file does with the marker of Drizzle. split: a new
 * statement starts after it, also in a comment. comment: it means nothing.
 * unknown: only accepted where both come to the same.
 */
export type Breakpoints = 'split' | 'comment' | 'unknown';

/**
 * Splits a file into statements. Knows about strings, quoted identifiers,
 * comments, dollar quoting, MySQL executable comments, DELIMITER, Drizzle
 * breakpoints and BEGIN ATOMIC bodies.
 */
export function lex(sql: string, dialect: Dialect, server?: Server, breakpoints: Breakpoints = 'unknown'): LexResult {
  const statements: RawStatement[] = [];
  const comments: Comment[] = [];
  const mysql = dialect === 'mysql';
  let tokens: Token[] = [];
  let depth = 0;
  let atomicDepth = 0;
  let delimiter = ';';
  let error: RawStatement['error'];
  let inExecutableComment = false;
  let i = sql.startsWith('\ufeff') ? 1 : 0;
  const n = sql.length;

  const flush = (): void => {
    if (depth > 0 && !error) error = { offset: tokens[0]?.start ?? i, reason: 'Unbalanced parentheses.' };
    const first = tokens[0];
    const last = tokens[tokens.length - 1];
    if (first && last) statements.push({ tokens, start: first.start, end: last.end, ...(error ? { error } : {}) });
    else if (error) statements.push({ tokens, start: error.offset, end: Math.min(n, error.offset + 1), error });
    tokens = [];
    depth = 0;
    atomicDepth = 0;
    error = undefined;
  };
  const push = (type: Token['type'], start: number, end: number): void => {
    const raw = sql.slice(start, end);
    tokens.push({ type, raw, text: type === 'word' ? raw.toUpperCase() : raw, start, end });
  };
  const fail = (offset: number, reason: string): void => {
    error ??= { offset, reason };
  };
  /** Returns the offset after the closing quote, or n when it never closes. */
  const quoted = (start: number, quote: string, backslash: boolean): number => {
    let j = start + 1;
    while (j < n) {
      const c = sql[j];
      if (backslash && c === '\\') j += 2;
      else if (c === quote) {
        if (sql[j + 1] === quote) j += 2;
        else return j + 1;
      } else j++;
    }
    fail(start, 'Unterminated quoted text.');
    return n;
  };

  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];

    if (SPACE.test(c)) {
      i++;
      continue;
    }

    // Line comments. MySQL needs a space or control character after "--".
    const dashes = c === '-' && next === '-';
    const breakpoint = dashes && breakpoints !== 'comment' && sql.startsWith(BREAKPOINT, i);
    if (
      (dashes && (!mysql || breakpoint || i + 2 >= n || /[\u0000-\u0020\u007f]/.test(sql[i + 2]!))) ||
      (mysql && c === '#')
    ) {
      // PostgreSQL also ends a comment at a bare carriage return. MySQL does not.
      const eol = mysql ? /\n/g : /[\r\n]/g;
      eol.lastIndex = i;
      let end = eol.exec(sql)?.index ?? n;
      // Drizzle splits the file wherever this text stands, also in a comment, and runs what follows it.
      // In a string or block comment the server refuses the part before it, so nothing after it runs.
      const eolAt = end;
      const marker = breakpoints === 'comment' ? -1 : sql.slice(i, end).indexOf(BREAKPOINT);
      if (marker >= 0) end = i + marker;
      if (end > i) comments.push({ start: i, end, text: sql.slice(i + (c === '#' ? 1 : 2), end).trim() });
      if (marker >= 0) {
        // MySQL refuses "-->", so there only Drizzle can run a statement that goes on until it.
        const goesOn = tokens.length > 0 && !(mysql && breakpoint);
        const at = end;
        flush();
        end += BREAKPOINT.length;
        if (breakpoints === 'unknown' && (goesOn || trim(sql.slice(end, eolAt)) !== '')) {
          fail(at, AMBIGUOUS);
          flush();
          end = eolAt;
        }
      }
      i = end;
      continue;
    }

    if (mysql && dashes && sql.startsWith(BREAKPOINT, i)) fail(i, 'Only Drizzle knows this marker. MySQL needs a space after "--" and refuses it.');

    if (c === '/' && next === '*') {
      // MySQL runs the content of /*! ... */, so it has to be linted.
      const exec = mysql ? /^\/\*!(\d{5,6})?/.exec(sql.slice(i, i + 10)) : null;
      const needed = Number(exec?.[1] ?? 0);
      const runs = !server || needed <= server.version[0] * 10000 + server.version[1] * 100 + server.version[2];
      if (exec && !runs && !server.given) {
        fail(i, 'This statement contains a comment that only newer MySQL versions run. Pass the version of the server.');
      }
      // Not run by this server, so it is an ordinary comment below.
      if (exec && (runs || !server.given)) {
        inExecutableComment = true;
        i += exec[0].length;
        continue;
      }
      const start = i;
      let level = 1;
      i += 2;
      while (i < n && level > 0) {
        if (sql[i] === '*' && sql[i + 1] === '/') {
          level--;
          i += 2;
        } else if ((!mysql || (exec && level === 1)) && sql[i] === '/' && sql[i + 1] === '*') {
          level++;
          i += 2;
        } else i++;
      }
      if (level > 0) fail(start, 'Unterminated comment.');
      else comments.push({ start, end: i, text: sql.slice(start + 2, i - 2).trim() });
      continue;
    }
    if (inExecutableComment && c === '*' && next === '/') {
      inExecutableComment = false;
      i += 2;
      continue;
    }

    if (sql.startsWith(delimiter, i) && (delimiter !== ';' || (depth === 0 && atomicDepth === 0))) {
      i += delimiter.length;
      flush();
      continue;
    }

    if (c === "'" || (mysql && c === '"')) {
      const previous = tokens[tokens.length - 1];
      const escapeString = !mysql && previous?.text === 'E' && previous.end === i;
      const end = quoted(i, c, mysql || escapeString);
      if (escapeString) {
        tokens.pop();
        push('string', i - 1, end);
      } else push('string', i, end);
      i = end;
      continue;
    }
    if (c === '`' ? mysql : c === '"') {
      const end = quoted(i, c, false);
      push('quoted', i, end);
      i = end;
      continue;
    }

    if (!mysql && c === '$') {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 80))?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        if (close === -1) fail(i, 'Unterminated dollar-quoted text.');
        const end = close === -1 ? n : close + tag.length;
        push('string', i, end);
        i = end;
        continue;
      }
    }

    if (/[0-9]/.test(c) || (c === '.' && next !== undefined && /[0-9]/.test(next))) {
      const m = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(sql.slice(i, i + 400))!;
      let end = i + m[0].length;
      // MySQL identifiers may start with a digit.
      const isWord = end < n && WORD.test(sql[end]!);
      while (end < n && WORD.test(sql[end]!)) end++;
      push(isWord ? 'word' : 'number', i, end);
      i = end;
      continue;
    }

    if (WORD_START.test(c)) {
      let end = i + 1;
      // "END$$": the delimiter can be made of identifier characters.
      while (end < n && WORD.test(sql[end]!) && (delimiter === ';' || !sql.startsWith(delimiter, end))) end++;
      const word = sql.slice(i, end).toUpperCase();
      if (mysql && word === 'DELIMITER' && tokens.length === 0) {
        let eol = sql.indexOf('\n', end);
        if (eol === -1) eol = n;
        const value = trim(sql.slice(end, eol));
        if (value) {
          delimiter = value;
          i = eol;
          continue;
        }
      }
      if (!mysql) {
        if (word === 'ATOMIC' && tokens[tokens.length - 1]?.text === 'BEGIN') atomicDepth = 1;
        else if (atomicDepth > 0 && word === 'CASE') atomicDepth++;
        else if (atomicDepth > 0 && word === 'END') atomicDepth--;
      }
      if (FALSE_SPACE.test(word)) {
        fail(i, 'This statement contains a non-breaking or other special space outside of quotes. The server reads it as a part of the name. Replace it with a normal space.');
      }
      push('word', i, end);
      i = end;
      continue;
    }

    if (c === '(') {
      depth++;
      if (depth > MAX_NESTING) fail(i, `Parentheses are nested deeper than ${MAX_NESTING} levels.`);
    } else if (c === ')') {
      depth--;
      if (depth < 0) {
        fail(i, 'Unbalanced parentheses.');
        depth = 0;
      }
    }
    push('op', i, i + 1);
    i++;
  }
  if (inExecutableComment) fail(tokens[0]?.start ?? n - 1, 'Unterminated comment.');
  flush();
  return { statements, comments };
}

/**
 * Same-length copy of a statement with comments (and MySQL executable-comment
 * markers) blanked, so parser offsets still match the source.
 */
export function blankNonTokens(stmt: RawStatement, sql: string): string {
  let out = '';
  let at = stmt.start;
  for (const t of stmt.tokens) {
    out += sql.slice(at, t.start).replace(/[^\r\n]/g, ' ') + t.raw;
    at = t.end;
  }
  return out;
}
