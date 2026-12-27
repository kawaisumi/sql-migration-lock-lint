import type { Token } from './parser/lexer.js';
import type { ColumnType, Dialect, SourceRange, Statement } from './types.js';

const RESERVED = new Set(
  (
    'all analyze and any array as asc between both by case cast check collate column constraint create cross current_date ' +
    'default delete desc distinct drop else end except exists false fetch for foreign from full grant group groups having in ' +
    'index inner insert intersect into is join key keys leading left like limit lock natural not null offset on only option or ' +
    'order outer over primary range rank references right row rows select set table then to trailing true union unique ' +
    'update user using values when where window with'
  ).split(' '),
);

/** Stands for a dot inside a quoted identifier, so that it is not taken for "schema.table". */
const INNER_DOT = '\u0001';

/** One part of a name as the parsers hand it over. */
export function namePart(name: string): string {
  return name.includes('.') ? name.replaceAll('.', INNER_DOT) : name;
}

/** Control, format (bidi, zero-width, tag) and line-separator characters. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const MAX_IDENTIFIER = 64;

/**
 * Prepares an identifier for output. Identifiers come from untrusted files and
 * end up in terminals and in model context, so invisible characters are dropped
 * and the length is capped at what the databases allow.
 */
export function cleanIdentifier(name: string): string {
  const cleaned = name.replaceAll(INNER_DOT, '.').replace(INVISIBLE, '');
  return cleaned.length > MAX_IDENTIFIER ? `${cleaned.slice(0, MAX_IDENTIFIER - 3)}...` : cleaned;
}

/** Quotes each part of a possibly qualified name only where the dialect needs it. */
export function quoteName(name: string, dialect: Dialect): string {
  return name
    .split('.')
    .map((part) => {
      const p = cleanIdentifier(part);
      const plain = dialect === 'mysql' ? /^[A-Za-z_][A-Za-z0-9_$]*$/ : /^[a-z_][a-z0-9_$]*$/;
      if (plain.test(p) && !RESERVED.has(p.toLowerCase())) return p;
      return dialect === 'mysql' ? `\`${p.replaceAll('`', '``')}\`` : `"${p.replaceAll('"', '""')}"`;
    })
    .join('.');
}

/** Name for display inside a message. */
export function displayName(name: string): string {
  return `"${cleanIdentifier(name).replaceAll('"', '')}"`;
}

/** PostgreSQL reports its internal names. People write the SQL ones. */
const PG_TYPE_NAMES: Record<string, string> = {
  int2: 'smallint',
  int4: 'integer',
  int8: 'bigint',
  float4: 'real',
  float8: 'double precision',
  bool: 'boolean',
  bpchar: 'char',
};

export function renderType(type: ColumnType, dialect: Dialect): string {
  // ENUM and SET members are data, so they are never shown.
  const list = type.args.some((a) => !/^\d{1,5}$/.test(a)) ? '<your list>' : type.args.join(',');
  const args = type.args.length > 0 ? `(${list})` : '';
  if (dialect === 'postgres') {
    const array = type.base.endsWith('[]') ? '[]' : '';
    const base = array ? type.base.slice(0, -2) : type.base;
    const known = Object.hasOwn(PG_TYPE_NAMES, base) ? PG_TYPE_NAMES[base] : undefined;
    return `${known ?? quoteName(base, dialect)}${args}${array}`;
  }
  const parts = [type.base.toUpperCase() + args];
  if (type.unsigned) parts.push('UNSIGNED');
  if (type.charset) parts.push(`CHARACTER SET ${type.charset}`);
  return parts.join(' ');
}

const MAX_SQL = 800;

/**
 * Source text of a range without comments. Undefined when it cannot be repeated
 * exactly: it holds a string literal, an identifier that would have to be
 * cleaned, or is too long. Callers then describe the change in words.
 */
export function renderTokens(tokens: Token[], skip: SourceRange[] = []): string | undefined {
  let out = '';
  let previous: Token | undefined;
  for (const t of tokens) {
    if (skip.some((r) => t.start >= r.start && t.end <= r.end)) continue;
    if (t.type === 'string' || t.raw.length > MAX_IDENTIFIER + 2) return undefined;
    if (t.type !== 'op' && t.raw.search(INVISIBLE) !== -1) return undefined;
    if (previous && t.start > previous.end) out += ' ';
    out += t.raw;
    if (out.length > MAX_SQL) return undefined;
    previous = t;
  }
  return out === '' ? undefined : out;
}

export function tokensIn(tokens: Token[], range: SourceRange): Token[] {
  return tokens.filter((t) => t.start >= range.start && t.end <= range.end);
}

const NOT_REPEATED = 'It is not repeated here, because it holds text values or is too long';

/** The statement with this ALGORITHM / LOCK clause: as SQL when it can be shown, and always in words. */
export function withClause(stmt: Statement, clause: string, skip: SourceRange[] = []): { sql?: string; step: string } {
  const alter = stmt.mysqlAlter!;
  const written = alter.style === 'index' ? clause.replace(', ', ' ') : clause;
  const step =
    `Keep your statement${skip.length > 0 ? ' but remove FIRST / AFTER,' : ''} and ` +
    (alter.clause.algorithm || alter.clause.lock ? 'replace its ALGORITHM / LOCK clause with' : 'add this clause at the end:') +
    ` ${written}. ${NOT_REPEATED}.`;
  if (alter.style === 'optimize') {
    return { sql: `ALTER TABLE ${quoteName(alter.table, 'mysql')} ENGINE=InnoDB, ${clause};`, step: RUN_SQL };
  }
  const head = alter.parts.length > 50 ? undefined : renderTokens(tokensIn(stmt.tokens, alter.head));
  if (head === undefined) return { step };
  if (alter.style === 'index') return { sql: `${head} ${written};`, step: RUN_SQL };
  const parts = alter.parts.map((p) => renderTokens(tokensIn(stmt.tokens, p), skip));
  const body = parts.join(', ');
  if (parts.includes(undefined) || body.length > MAX_SQL) return { step };
  // Partition clauses have to come last, and some follow without a comma.
  const sql = /\bPARTITION(?:S|ING)?\b/i.test(body)
    ? `${head} ${clause}${/^(?:PARTITION|REMOVE)\b/i.test(body) ? '' : ','} ${body};`
    : `${head} ${body}, ${clause};`;
  return { sql, step: RUN_SQL };
}

/** Says nothing that the presence of sql does not say, so the CLI leaves it out. */
export const RUN_SQL = 'Run the statement in sql.';

/** For steps: the statement itself when it can be shown, or how to refer to it. */
export const HIDDEN_STATEMENT = 'your statement (not repeated here, because it holds text values or is too long)';

export function article(lock: string): string {
  return `${/^[AEIOU]/.test(lock) ? 'an' : 'a'} ${lock}`;
}
