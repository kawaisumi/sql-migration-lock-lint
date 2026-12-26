import type { ColumnType, Dialect } from './types.js';

const RESERVED = new Set(
  (
    'all analyze and any array as asc between both by case cast check collate column constraint create cross current_date ' +
    'default delete desc distinct drop else end except exists false fetch for foreign from full grant group groups having in ' +
    'index inner insert intersect into is join key keys leading left like limit lock natural not null offset on only option or ' +
    'order outer over primary range rank references right row rows select set table then to trailing true union unique ' +
    'update user using values when where window with'
  ).split(' '),
);

/**
 * Prepares an identifier for output. Identifiers come from untrusted files and
 * end up in terminals and in model context, so control characters are dropped
 * and the length is capped at what the databases allow.
 */
export function cleanIdentifier(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '');
  return cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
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

export function renderType(type: ColumnType): string {
  // ENUM and SET members are data, so they are masked like any other literal.
  const args = type.args.map((a) => (/^\d+$/.test(a) ? a : "'***'"));
  const parts = [type.base.toUpperCase() + (args.length > 0 ? `(${args.join(',')})` : '')];
  if (type.unsigned) parts.push('UNSIGNED');
  if (type.charset) parts.push(`CHARACTER SET ${cleanIdentifier(type.charset)}`);
  return parts.join(' ');
}

const MAX_SQL = 800;

/** Statement text for a rewrite, or undefined when it is too long to be useful. */
export function shortSql(text: string): string | undefined {
  if (text.length > MAX_SQL * 2) return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069]/g, '');
  return cleaned.length <= MAX_SQL ? cleaned : undefined;
}

/** Appends ALGORITHM / LOCK to a masked ALTER TABLE, replacing the ones already there. */
export function withClause(maskedAlter: string, clause: string): string | undefined {
  // Checked first, because this runs once per finding.
  if (shortSql(maskedAlter) === undefined) return undefined;
  const bare = maskedAlter
    .replace(/,\s*(?:ALGORITHM|LOCK)\s*=?\s*[A-Za-z]+/gi, '')
    .replace(/\s(?:ALGORITHM|LOCK)\s*=\s*[A-Za-z]+\s*,/gi, ' ');
  return shortSql(`${bare}, ${clause};`);
}
