import type { ColumnPosition, ColumnType, DdlOp, MysqlClause, MysqlDdlClass } from '../types.js';
import { Cursor, splitTopLevel } from './cursor.js';
import type { Token } from './lexer.js';

/*
 * npm SQL parsers miss valid MySQL DDL (CONVERT TO, PARTITION BY, multi-column
 * ADD), and a linter must not guess. This grammar covers ALTER TABLE and column
 * definitions, and throws on anything it does not recognize.
 */

const TYPES = new Set(
  (
    'TINYINT SMALLINT MEDIUMINT INT INTEGER BIGINT INT1 INT2 INT3 INT4 INT8 DECIMAL DEC NUMERIC FIXED FLOAT DOUBLE REAL BIT ' +
    'BOOL BOOLEAN SERIAL DATE TIME DATETIME TIMESTAMP YEAR CHAR CHARACTER VARCHAR NCHAR NVARCHAR BINARY VARBINARY TINYBLOB ' +
    'BLOB MEDIUMBLOB LONGBLOB TINYTEXT TEXT MEDIUMTEXT LONGTEXT ENUM SET JSON GEOMETRY POINT LINESTRING POLYGON ' +
    'MULTIPOINT MULTILINESTRING MULTIPOLYGON GEOMETRYCOLLECTION GEOMCOLLECTION'
  ).split(' '),
);
const TYPE_ALIAS: Record<string, string> = {
  integer: 'int',
  int1: 'tinyint',
  int2: 'smallint',
  int3: 'mediumint',
  int4: 'int',
  int8: 'bigint',
  dec: 'decimal',
  numeric: 'decimal',
  fixed: 'decimal',
  real: 'double',
  bool: 'tinyint',
  boolean: 'tinyint',
  character: 'char',
};

interface ColumnDef {
  type: ColumnType;
  generated?: 'STORED' | 'VIRTUAL';
  autoIncrement?: boolean;
  /** A key or CHECK in the definition is an extra action on an existing table. */
  inlineClass?: MysqlDdlClass;
}

function parseType(c: Cursor): ColumnType {
  const t = c.next();
  if (t.type !== 'word' || !TYPES.has(t.text)) return c.fail('Unknown column type.');
  let base = t.text.toLowerCase();
  if (base === 'double') c.eat('PRECISION');
  if ((base === 'char' || base === 'character') && c.eat('VARYING')) base = 'varchar';
  const type: ColumnType = { base: TYPE_ALIAS[base] ?? base, args: [] };
  if (c.is('(')) {
    type.args = splitTopLevel(c.group()).map((part) => {
      const only = part[0];
      if (part.length !== 1 || !only || (only.type !== 'number' && only.type !== 'string')) {
        return c.fail('Invalid type arguments.');
      }
      return only.raw;
    });
  }
  return type;
}

function parseDefault(c: Cursor): void {
  if (c.is('(')) {
    c.group();
    return;
  }
  if (!c.eat('-')) c.eat('+');
  const t = c.next();
  if (t.type === 'string' || t.type === 'number') return;
  if (t.type !== 'word') c.fail('Invalid DEFAULT value.');
  // b'0', x'1F', _utf8mb4'text'
  if (c.peek()?.type === 'string' && (/^[BXN]$/.test(t.text) || t.text.startsWith('_'))) c.next();
  else if (/^(NULL|TRUE|FALSE)$/.test(t.text)) return;
  else if (/^(CURRENT_TIMESTAMP|NOW|LOCALTIME|LOCALTIMESTAMP|CURRENT_DATE|CURRENT_TIME)$/.test(t.text)) {
    parsePrecision(c);
  } else c.fail('Invalid DEFAULT value.');
}

function parsePrecision(c: Cursor): void {
  if (!c.eat('(')) return;
  if (c.peek()?.type === 'number') c.next();
  c.expect(')');
}

function parseReferences(c: Cursor): void {
  c.expect('REFERENCES');
  c.name();
  if (c.is('(')) c.group();
  if (c.eat('MATCH')) c.next();
  while (c.eat('ON')) {
    if (!c.eat('DELETE')) c.expect('UPDATE');
    if (!(c.eat('CASCADE') || c.eat('RESTRICT') || c.eat('SET', 'NULL') || c.eat('SET', 'DEFAULT'))) {
      c.expect('NO', 'ACTION');
    }
  }
}

function parseColumnDef(c: Cursor): ColumnDef {
  const def: ColumnDef = { type: parseType(c) };
  for (;;) {
    if (c.eat('NOT', 'NULL')) {
      def.type.notNull = true;
      continue;
    }
    if (c.eat('NULL') || c.eat('SIGNED') || c.eat('ZEROFILL')) continue;
    if (c.eat('VISIBLE') || c.eat('INVISIBLE')) continue;
    if (c.eat('UNSIGNED')) def.type.unsigned = true;
    else if (c.eat('BINARY')) continue;
    else if (c.eat('CHARACTER', 'SET') || c.eat('CHARSET')) def.type.charset = charsetName(c);
    else if (c.eat('COLLATE')) def.type.collate = charsetName(c);
    else if (c.eat('DEFAULT')) parseDefault(c);
    else if (c.eat('ON', 'UPDATE')) parseDefault(c);
    else if (c.eat('AUTO_INCREMENT')) def.autoIncrement = true;
    else if (c.eat('COMMENT')) c.string();
    else if (c.eat('PRIMARY', 'KEY') || c.eat('PRIMARY')) def.inlineClass = 'online-rebuild';
    else if (c.eat('UNIQUE')) {
      c.eat('KEY');
      def.inlineClass ??= 'online';
    } else if (c.eat('KEY')) def.inlineClass = 'online-rebuild';
    else if (c.eat('GENERATED', 'ALWAYS') || c.is('AS')) {
      c.expect('AS');
      c.group();
      def.generated = c.eat('STORED') ? 'STORED' : 'VIRTUAL';
      if (def.generated === 'VIRTUAL') c.eat('VIRTUAL');
    } else if (c.is('CHECK') || c.is('CONSTRAINT')) {
      if (c.eat('CONSTRAINT') && !c.is('CHECK')) c.ident();
      parseCheck(c);
      def.inlineClass = 'copy';
    } else if (c.is('REFERENCES')) parseReferences(c);
    else if (c.eat('SRID')) {
      if (c.next().type !== 'number') c.fail('Invalid SRID.');
    } else if (c.eat('STORAGE') || c.eat('COLUMN_FORMAT')) c.ident();
    else if (c.eat('ENGINE_ATTRIBUTE') || c.eat('SECONDARY_ENGINE_ATTRIBUTE')) {
      c.eat('=');
      c.string();
    } else break;
  }
  return def;
}

function charsetName(c: Cursor): string {
  const t = c.next();
  return (t.type === 'string' ? t.raw.slice(1, -1) : t.raw).toLowerCase();
}

function parseCheck(c: Cursor): void {
  c.expect('CHECK');
  c.group();
  if (!c.eat('NOT', 'ENFORCED')) c.eat('ENFORCED');
}

function parsePosition(c: Cursor): ColumnPosition | undefined {
  if (c.eat('FIRST')) return 'FIRST';
  if (c.eat('AFTER')) {
    c.ident();
    return 'AFTER';
  }
  return undefined;
}

/** Index parts and options after KEY / INDEX. */
function parseIndexTail(c: Cursor): string | undefined {
  let name: string | undefined;
  if (!c.is('(') && !c.is('USING')) name = c.ident();
  if (c.eat('USING')) c.ident();
  c.group();
  for (;;) {
    if (c.eat('USING')) c.ident();
    else if (c.eat('COMMENT')) c.string();
    else if (c.eat('VISIBLE') || c.eat('INVISIBLE')) continue;
    else if (c.eat('WITH', 'PARSER')) c.ident();
    else if (c.eat('KEY_BLOCK_SIZE')) {
      c.eat('=');
      c.next();
    } else return name;
  }
}

/** Key, constraint and foreign key definitions, shared by CREATE and ALTER. */
function parseKeyDef(c: Cursor): MysqlDdlClass | undefined {
  if (c.eat('INDEX') || c.eat('KEY')) {
    parseIndexTail(c);
    return 'online';
  }
  if (c.eat('FULLTEXT') || c.eat('SPATIAL')) {
    if (!c.eat('INDEX')) c.eat('KEY');
    parseIndexTail(c);
    return 'shared';
  }
  if (c.eat('CONSTRAINT') && !c.is('PRIMARY') && !c.is('UNIQUE') && !c.is('FOREIGN') && !c.is('CHECK')) c.ident();
  if (c.eat('PRIMARY', 'KEY')) {
    parseIndexTail(c);
    return 'online-rebuild';
  }
  if (c.eat('UNIQUE')) {
    if (!c.eat('INDEX')) c.eat('KEY');
    parseIndexTail(c);
    return 'online';
  }
  if (c.eat('FOREIGN', 'KEY')) {
    if (!c.is('(')) c.ident();
    c.group();
    parseReferences(c);
    // INPLACE only works with foreign_key_checks=OFF.
    return 'copy';
  }
  if (c.is('CHECK')) {
    parseCheck(c);
    return 'copy';
  }
  return undefined;
}

const TABLE_OPTIONS: Record<string, MysqlDdlClass> = {
  ENGINE: 'online-rebuild',
  ROW_FORMAT: 'online-rebuild',
  KEY_BLOCK_SIZE: 'online-rebuild',
  AUTO_INCREMENT: 'metadata',
  COMMENT: 'metadata',
  COLLATE: 'metadata',
  CHARSET: 'metadata',
  STATS_PERSISTENT: 'metadata',
  STATS_AUTO_RECALC: 'metadata',
  STATS_SAMPLE_PAGES: 'metadata',
  MAX_ROWS: 'metadata',
  MIN_ROWS: 'metadata',
  AVG_ROW_LENGTH: 'metadata',
  CHECKSUM: 'metadata',
  DELAY_KEY_WRITE: 'metadata',
  PACK_KEYS: 'metadata',
  TABLESPACE: 'online-rebuild',
  COMPRESSION: 'metadata',
  ENCRYPTION: 'copy',
};

function parseTableOption(c: Cursor): { label: string; class: MysqlDdlClass; charset?: string } | undefined {
  c.eat('DEFAULT');
  if (c.eat('CHARACTER', 'SET') || c.eat('CHARSET')) {
    c.eat('=');
    return { label: 'DEFAULT CHARACTER SET', class: 'metadata', charset: charsetName(c) };
  }
  const word = c.peek();
  if (word?.type !== 'word' || !Object.hasOwn(TABLE_OPTIONS, word.text)) return undefined;
  c.next();
  c.eat('=');
  if (c.next().type === 'op') c.fail('Invalid table option.');
  return { label: word.text, class: TABLE_OPTIONS[word.text]! };
}

function parseEnumClause<T extends string>(c: Cursor, allowed: readonly T[]): T {
  c.eat('=');
  const value = c.next().text as T;
  return allowed.includes(value) ? value : c.fail('Unknown ALGORITHM or LOCK value.');
}

export interface MysqlAlter {
  table: string;
  clause: MysqlClause;
  ops: DdlOp[];
}

/** tokens: the whole statement, starting with ALTER TABLE. */
export function parseAlterTable(tokens: Token[], end: number): MysqlAlter {
  const head = new Cursor(tokens, end);
  head.expect('ALTER', 'TABLE');
  const table = head.name();
  const headLength = tokens.findIndex((t) => t.start === head.offset);
  if (headLength === -1) head.fail('ALTER TABLE has no action.');

  const clause: MysqlClause = {};
  const ops: DdlOp[] = [];
  for (const part of splitTopLevel(tokens.slice(headLength))) {
    const c = new Cursor(part, part[part.length - 1]?.end ?? end);
    if (c.done) c.fail('Empty ALTER TABLE action.');
    parseAction(c, table, clause, ops);
    if (!c.done) c.fail('Unexpected text in ALTER TABLE action.');
  }
  // Dropping and adding the primary key together is an online rebuild. Dropping it alone is a copy.
  const isPrimary = (op: DdlOp, label: string): boolean => op.op === 'mysql_other' && op.label === label;
  if (ops.some((op) => isPrimary(op, 'ADD PRIMARY KEY'))) {
    for (const op of ops) if (isPrimary(op, 'DROP PRIMARY KEY')) Object.assign(op, { class: 'online-rebuild' });
  }
  return { table, clause, ops };
}

function parseAction(c: Cursor, table: string, clause: MysqlClause, ops: DdlOp[]): void {
  const offset = c.offset;
  const other = (label: string, cls: MysqlDdlClass): void => {
    ops.push({ op: 'mysql_other', label, class: cls, offset });
  };

  if (c.eat('ALGORITHM')) {
    clause.algorithm = parseEnumClause(c, ['DEFAULT', 'INSTANT', 'INPLACE', 'COPY'] as const);
    return;
  }
  if (c.eat('LOCK')) {
    clause.lock = parseEnumClause(c, ['DEFAULT', 'NONE', 'SHARED', 'EXCLUSIVE'] as const);
    return;
  }

  if (c.eat('ADD')) {
    if (c.eat('PARTITION')) {
      if (c.eat('PARTITIONS')) c.next();
      else c.group();
      return other('ADD PARTITION', 'metadata');
    }
    const explicitColumn = c.eat('COLUMN');
    if (!explicitColumn) {
      const foreign = c.is('FOREIGN') || c.is('CONSTRAINT', 'FOREIGN') || (c.is('CONSTRAINT') && c.peek(2)?.text === 'FOREIGN');
      const primary = c.is('PRIMARY') || c.is('CONSTRAINT', 'PRIMARY') || (c.is('CONSTRAINT') && c.peek(2)?.text === 'PRIMARY');
      const key = parseKeyDef(c);
      if (key) return other(primary ? 'ADD PRIMARY KEY' : foreign ? 'ADD FOREIGN KEY' : key === 'copy' ? 'ADD CHECK' : 'ADD INDEX', key);
    }
    if (c.is('(')) {
      const inner = c.group();
      for (const part of splitTopLevel(inner)) {
        const pc = new Cursor(part, part[part.length - 1]?.end ?? offset);
        const at = pc.offset;
        const key = parseKeyDef(pc);
        if (key) ops.push({ op: 'mysql_other', label: 'ADD INDEX', class: key, offset: at });
        else addColumn(pc, table, ops, at);
        if (!pc.done) pc.fail('Unexpected text in column definition.');
      }
      return;
    }
    addColumn(c, table, ops, offset);
    return;
  }

  if (c.eat('DROP')) {
    if (c.eat('PRIMARY', 'KEY')) return other('DROP PRIMARY KEY', 'copy');
    if (c.eat('INDEX') || c.eat('KEY')) {
      c.ident();
      return other('DROP INDEX', 'metadata');
    }
    if (c.eat('FOREIGN', 'KEY') || c.eat('CHECK') || c.eat('CONSTRAINT')) {
      c.ident();
      return other('DROP CONSTRAINT', 'metadata');
    }
    if (c.eat('PARTITION')) {
      nameList(c);
      return other('DROP PARTITION', 'metadata');
    }
    c.eat('COLUMN');
    ops.push({ op: 'drop_column', table, column: c.ident(), offset });
    return;
  }

  if (c.is('MODIFY') || c.is('CHANGE')) {
    const change = c.next().text === 'CHANGE';
    c.eat('COLUMN');
    const column = c.ident();
    const newName = change ? c.ident() : undefined;
    const def = parseColumnDef(c);
    const position = parsePosition(c);
    ops.push({
      op: 'change_type',
      table,
      column,
      type: def.type,
      offset,
      ...(newName !== undefined ? { newName } : {}),
      ...(position ? { position } : {}),
    });
    if (def.generated === 'STORED') other('MODIFY generated column', 'copy');
    return;
  }

  if (c.eat('RENAME')) {
    if (c.eat('COLUMN')) {
      const column = c.ident();
      c.expect('TO');
      ops.push({ op: 'rename_column', table, column, to: c.ident(), offset });
      return;
    }
    if (c.eat('INDEX') || c.eat('KEY')) {
      c.ident();
      c.expect('TO');
      c.ident();
      return other('RENAME INDEX', 'metadata');
    }
    if (!c.eat('TO')) c.eat('AS');
    ops.push({ op: 'rename_table', from: table, to: c.name(), offset });
    return;
  }

  if (c.eat('ALTER')) {
    if (c.eat('INDEX')) {
      c.ident();
      if (!c.eat('VISIBLE')) c.expect('INVISIBLE');
      return other('ALTER INDEX', 'metadata');
    }
    if (c.eat('CHECK') || c.eat('CONSTRAINT')) {
      c.ident();
      if (c.eat('NOT')) {
        c.expect('ENFORCED');
        return other('ALTER CHECK', 'metadata');
      }
      c.expect('ENFORCED');
      return other('ALTER CHECK ENFORCED', 'copy');
    }
    c.eat('COLUMN');
    c.ident();
    if (c.eat('DROP', 'DEFAULT')) return other('ALTER COLUMN', 'metadata');
    c.expect('SET');
    if (!(c.eat('VISIBLE') || c.eat('INVISIBLE'))) {
      c.expect('DEFAULT');
      parseDefault(c);
    }
    return other('ALTER COLUMN', 'metadata');
  }

  if (c.eat('CONVERT', 'TO')) {
    if (!c.eat('CHARACTER', 'SET')) c.expect('CHARSET');
    const charset = charsetName(c);
    if (c.eat('COLLATE')) charsetName(c);
    ops.push({ op: 'convert_charset', table, charset, offset });
    return;
  }
  if (c.eat('FORCE')) return other('FORCE', 'online-rebuild');
  if (c.eat('ORDER', 'BY')) {
    while (!c.done) c.next();
    return other('ORDER BY', 'copy');
  }
  if (c.eat('DISABLE', 'KEYS') || c.eat('ENABLE', 'KEYS')) return other('KEYS', 'metadata');
  if (c.is('PARTITION', 'BY')) {
    parsePartitionBy(c);
    return other('PARTITION BY', 'copy');
  }
  if (c.eat('REMOVE', 'PARTITIONING')) return other('REMOVE PARTITIONING', 'copy');
  if (c.eat('TRUNCATE', 'PARTITION')) {
    nameList(c);
    return other('TRUNCATE PARTITION', 'metadata');
  }
  if (c.is('REORGANIZE', 'PARTITION') || c.is('COALESCE', 'PARTITION') || c.is('REBUILD', 'PARTITION')) {
    const label = `${c.next().text} ${c.next().text}`;
    if (c.peek()?.type === 'number') c.next();
    else {
      nameList(c);
      if (c.eat('INTO')) c.group();
    }
    return other(label, 'shared');
  }

  // One or more table options, separated by spaces.
  let matched = false;
  while (!c.done) {
    const at = c.offset;
    const option = parseTableOption(c);
    if (!option) break;
    matched = true;
    ops.push({ op: 'mysql_other', label: option.label, class: option.class, offset: at });
  }
  if (!matched) c.fail('Unknown ALTER TABLE action.');
}

function nameList(c: Cursor): void {
  do c.ident();
  while (c.eat(','));
}

function addColumn(c: Cursor, table: string, ops: DdlOp[], offset: number): void {
  const column = c.ident();
  const def = parseColumnDef(c);
  const position = parsePosition(c);
  ops.push({
    op: 'add_column',
    table,
    column,
    type: def.type,
    offset,
    ...(position ? { position } : {}),
    ...(def.generated ? { generated: def.generated } : {}),
    ...(def.autoIncrement ? { autoIncrement: true } : {}),
  });
  if (def.inlineClass) ops.push({ op: 'mysql_other', label: 'inline key or CHECK', class: def.inlineClass, offset });
}

function parsePartitionBy(c: Cursor): void {
  c.expect('PARTITION', 'BY');
  c.eat('LINEAR');
  if (!(c.eat('HASH') || c.eat('KEY') || c.eat('RANGE') || c.eat('LIST'))) c.fail('Unknown partition type.');
  c.eat('COLUMNS');
  if (c.eat('ALGORITHM')) {
    c.expect('=');
    c.next();
  }
  c.group();
  if (c.eat('PARTITIONS')) c.next();
  if (c.is('SUBPARTITION')) c.fail('Subpartitions are not supported.');
  if (c.is('(')) {
    for (const part of splitTopLevel(c.group())) {
      new Cursor(part, c.offset).expect('PARTITION');
    }
  }
}

/** CREATE TABLE with a column list. Returns undefined for LIKE / AS SELECT forms. */
export function parseCreateTable(tokens: Token[], end: number): DdlOp | undefined {
  const c = new Cursor(tokens, end);
  const offset = c.offset;
  c.expect('CREATE');
  c.eat('TEMPORARY');
  c.expect('TABLE');
  const ifNotExists = c.eat('IF', 'NOT', 'EXISTS');
  const table = c.name();
  const columns = new Map<string, ColumnType>();
  if (!c.is('(') || c.peek(1)?.text === 'LIKE' || c.peek(1)?.text === 'SELECT') return undefined;
  for (const part of splitTopLevel(c.group())) {
    const pc = new Cursor(part, part[part.length - 1]?.end ?? offset);
    if (!parseKeyDef(pc)) {
      const name = pc.ident();
      columns.set(name.toLowerCase(), parseColumnDef(pc).type);
    }
    if (!pc.done) pc.fail('Unexpected text in column definition.');
  }
  let charset: string | undefined;
  while (!c.done && !c.is('PARTITION')) {
    c.eat(',');
    const option = parseTableOption(c);
    if (!option) return undefined;
    charset = option.charset ?? charset;
  }
  if (!c.done) parsePartitionBy(c);
  if (!c.done) c.fail('Unexpected text after CREATE TABLE.');
  return { op: 'create_table', table, ifNotExists, columns, offset, ...(charset ? { charset } : {}) };
}
