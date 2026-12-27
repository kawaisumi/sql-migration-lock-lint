import type { ColumnPosition, ColumnType, DdlOp, ForeignKey, IndexDef, IndexKind, MysqlAlter, MysqlClause, MysqlDdlClass, SourceRange, Statement } from '../types.js';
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
/** Only these may be shown again, because a literal can be written in the same place. */
const CHARSETS = new Set(
  (
    'armscii8 ascii big5 binary cp1250 cp1251 cp1256 cp1257 cp850 cp852 cp866 cp932 dec8 eucjpms euckr gb18030 gb2312 gbk ' +
    'geostd8 greek hebrew hp8 keybcs2 koi8r koi8u latin1 latin2 latin5 latin7 macce macroman sjis swe7 tis620 ucs2 ujis ' +
    'utf16 utf16le utf32 utf8 utf8mb3 utf8mb4'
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
  expressionDefault?: boolean;
  /** A key or CHECK in the definition is an extra action on an existing table. */
  inlineKey?: IndexKind;
  inlineCheck?: boolean;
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

/** Returns true for DEFAULT (expression). */
function parseDefault(c: Cursor): boolean {
  if (c.is('(')) {
    c.group();
    return true;
  }
  parseDefaultValue(c);
  return false;
}

function parseDefaultValue(c: Cursor): void {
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

function parseReferences(c: Cursor): Omit<ForeignKey, 'columns'> {
  c.expect('REFERENCES');
  const table = c.name();
  const references = c.is('(') ? columnNames(c.group()) : [];
  if (c.eat('MATCH')) c.next();
  while (c.eat('ON')) {
    if (!c.eat('DELETE')) c.expect('UPDATE');
    if (!(c.eat('CASCADE') || c.eat('RESTRICT') || c.eat('SET', 'NULL') || c.eat('SET', 'DEFAULT'))) {
      c.expect('NO', 'ACTION');
    }
  }
  return { table, references };
}

function columnNames(tokens: Token[]): string[] {
  return splitTopLevel(tokens).map((t) => new Cursor(t, t[0]?.end ?? 0).ident());
}

function parseColumnDef(c: Cursor): ColumnDef {
  const def: ColumnDef = { type: parseType(c) };
  for (;;) {
    if (c.eat('NOT', 'NULL')) {
      def.type.notNull = true;
      continue;
    }
    if (c.eat('NOT', 'SECONDARY')) continue;
    if (c.eat('NULL') || c.eat('SIGNED') || c.eat('ZEROFILL')) continue;
    if (c.eat('VISIBLE') || c.eat('INVISIBLE')) continue;
    if (c.eat('UNSIGNED')) def.type.unsigned = true;
    else if (c.eat('BINARY')) continue;
    else if (c.eat('CHARACTER', 'SET') || c.eat('CHARSET')) def.type.charset = charsetName(c);
    else if (c.eat('COLLATE')) def.type.collate = collationName(c);
    else if (c.eat('DEFAULT')) {
      def.type.hasDefault = true;
      if (parseDefault(c)) def.expressionDefault = true;
    }
    else if (c.eat('ON', 'UPDATE')) parseDefault(c);
    else if (c.eat('AUTO_INCREMENT')) def.type.autoIncrement = true;
    else if (c.eat('COMMENT')) c.string();
    else if (c.eat('PRIMARY', 'KEY') || c.eat('PRIMARY')) def.inlineKey = 'primary';
    else if (c.eat('UNIQUE')) {
      c.eat('KEY');
      def.inlineKey ??= 'unique';
    } else if (c.eat('KEY')) def.inlineKey = 'primary';
    else if (c.eat('GENERATED', 'ALWAYS') || c.is('AS')) {
      c.expect('AS');
      c.group();
      def.type.generated = c.eat('STORED') ? 'STORED' : 'VIRTUAL';
      if (def.type.generated === 'VIRTUAL') c.eat('VIRTUAL');
    } else if (c.is('CHECK') || c.is('CONSTRAINT')) {
      if (c.eat('CONSTRAINT') && !c.is('CHECK')) c.ident();
      if (parseCheck(c)) def.inlineCheck = true;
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

function nameOrString(c: Cursor): string {
  const t = c.next();
  return (t.type === 'string' ? t.raw.slice(1, -1) : t.raw).toLowerCase();
}

function charsetName(c: Cursor): string {
  const name = nameOrString(c);
  return CHARSETS.has(name) ? name : c.fail('Unknown character set.');
}

function collationName(c: Cursor): string {
  const name = nameOrString(c);
  return /^[a-z0-9_]{1,40}$/.test(name) && CHARSETS.has(name.split('_')[0]!) ? name : c.fail('Unknown collation.');
}

/** Returns whether the CHECK is enforced. */
function parseCheck(c: Cursor): boolean {
  c.expect('CHECK');
  c.group();
  if (c.eat('NOT', 'ENFORCED')) return false;
  c.eat('ENFORCED');
  return true;
}

function parsePosition(c: Cursor): { position: ColumnPosition; after?: string; positionRange: SourceRange } | undefined {
  const start = c.offset;
  const position = c.eat('FIRST') ? 'FIRST' : c.eat('AFTER') ? 'AFTER' : undefined;
  if (!position) return undefined;
  const after = position === 'AFTER' ? c.ident() : undefined;
  return { position, ...(after !== undefined ? { after } : {}), positionRange: { start, end: c.previousEnd } };
}

/** Name, parts and options after KEY / INDEX. */
function parseIndexTail(c: Cursor, kind: IndexKind): IndexDef {
  let name: string | undefined;
  if (!c.is('(') && !c.is('USING')) name = c.ident();
  if (c.eat('USING')) c.ident();
  const index = { ...parseIndexParts(c, kind), ...(name !== undefined ? { name } : {}) };
  for (;;) {
    if (c.eat('USING')) c.ident();
    else if (c.eat('COMMENT')) c.string();
    else if (c.eat('VISIBLE') || c.eat('INVISIBLE')) continue;
    else if (c.eat('WITH', 'PARSER')) c.ident();
    else if (c.eat('KEY_BLOCK_SIZE')) {
      c.eat('=');
      c.next();
    } else if (c.eat('ENGINE_ATTRIBUTE') || c.eat('SECONDARY_ENGINE_ATTRIBUTE')) {
      c.eat('=');
      c.string();
    } else return index;
  }
}

function parseIndexParts(c: Cursor, kind: IndexKind): IndexDef {
  const columns: string[] = [];
  let functional = false;
  for (const part of splitTopLevel(c.group())) {
    const pc = new Cursor(part, c.offset);
    if (pc.is('(')) {
      pc.group();
      functional = true;
    } else {
      columns.push(pc.ident().toLowerCase());
      if (pc.is('(')) pc.group();
    }
    if (!pc.eat('ASC')) pc.eat('DESC');
    if (!pc.done) pc.fail('Unexpected text in the index definition.');
  }
  const name = columns[0] ?? 'functional_index';
  return { kind, name: kind === 'primary' ? 'PRIMARY' : name, columns, ...(functional ? { functional } : {}) };
}

interface KeyDef {
  foreignKey?: ForeignKey;
  label: string;
  class: MysqlDdlClass;
  index?: IndexDef;
}

function indexClass(index: IndexDef): MysqlDdlClass {
  if (index.kind === 'primary') return 'online-rebuild';
  // Indexing an expression adds a hidden column, which takes a write lock.
  return index.kind === 'fulltext' || index.kind === 'spatial' || index.functional ? 'shared' : 'online';
}

/** Key, constraint and foreign key definitions, shared by CREATE and ALTER. */
function parseKeyDef(c: Cursor): KeyDef | undefined {
  const key = (kind: IndexKind): KeyDef => {
    const index = parseIndexTail(c, kind);
    if (kind === 'primary') index.name = 'PRIMARY';
    return { label: kind === 'primary' ? 'ADD PRIMARY KEY' : 'ADD INDEX', class: indexClass(index), index };
  };
  if (c.eat('INDEX') || c.eat('KEY')) return key('index');
  if (c.is('FULLTEXT') || c.is('SPATIAL')) {
    const kind = c.next().text === 'FULLTEXT' ? 'fulltext' : 'spatial';
    if (!c.eat('INDEX')) c.eat('KEY');
    return key(kind);
  }
  if (c.eat('CONSTRAINT') && !c.is('PRIMARY') && !c.is('UNIQUE') && !c.is('FOREIGN') && !c.is('CHECK')) c.ident();
  if (c.eat('PRIMARY', 'KEY')) return key('primary');
  if (c.eat('UNIQUE')) {
    if (!c.eat('INDEX')) c.eat('KEY');
    return key('unique');
  }
  if (c.eat('FOREIGN', 'KEY')) {
    if (!c.is('(')) c.ident();
    const columns = columnNames(c.group());
    const foreignKey = { columns, ...parseReferences(c) };
    // INPLACE only works with foreign_key_checks=OFF.
    return { label: 'ADD FOREIGN KEY', class: 'copy', foreignKey };
  }
  if (c.is('CHECK')) {
    const enforced = parseCheck(c);
    return { label: 'ADD CHECK', class: enforced ? 'copy' : 'metadata' };
  }
  return undefined;
}

const TABLE_OPTIONS: Record<string, MysqlDdlClass> = {
  ENGINE: 'online-rebuild',
  ROW_FORMAT: 'online-rebuild',
  KEY_BLOCK_SIZE: 'online-rebuild',
  AUTO_INCREMENT: 'metadata-inplace',
  COMMENT: 'metadata-inplace',
  COLLATE: 'metadata-inplace',
  CHARSET: 'metadata-inplace',
  STATS_PERSISTENT: 'metadata-inplace',
  STATS_AUTO_RECALC: 'metadata-inplace',
  STATS_SAMPLE_PAGES: 'metadata-inplace',
  MAX_ROWS: 'metadata-inplace',
  MIN_ROWS: 'metadata-inplace',
  AVG_ROW_LENGTH: 'metadata-inplace',
  CHECKSUM: 'metadata-inplace',
  DELAY_KEY_WRITE: 'metadata-inplace',
  PACK_KEYS: 'metadata-inplace',
  TABLESPACE: 'online-rebuild',
  COMPRESSION: 'metadata-inplace',
  ENCRYPTION: 'copy',
};

interface TableOption {
  label: string;
  class: MysqlDdlClass;
  charset?: string;
  compressed?: boolean;
}

function parseTableOption(c: Cursor): TableOption | undefined {
  c.eat('DEFAULT');
  if (c.eat('CHARACTER', 'SET') || c.eat('CHARSET')) {
    c.eat('=');
    return { label: 'DEFAULT CHARACTER SET', class: 'metadata-inplace', charset: charsetName(c) };
  }
  const word = c.peek();
  if (word?.type !== 'word' || !Object.hasOwn(TABLE_OPTIONS, word.text)) return undefined;
  c.next();
  c.eat('=');
  if (word.text === 'COLLATE') {
    // The charset follows from the collation.
    return { label: 'COLLATE', class: 'metadata-inplace', charset: collationName(c).split('_')[0]! };
  }
  const value = c.next();
  if (value.type === 'op') c.fail('Invalid table option.');
  const option: TableOption = { label: word.text, class: TABLE_OPTIONS[word.text]! };
  if (word.text === 'ROW_FORMAT') option.compressed = value.text === 'COMPRESSED';
  if (word.text === 'KEY_BLOCK_SIZE') option.compressed = value.text !== '0';
  return option;
}

function parseEnumClause<T extends string>(c: Cursor, allowed: readonly T[]): T {
  c.eat('=');
  const value = c.next().text as T;
  return allowed.includes(value) ? value : c.fail('Unknown ALGORITHM or LOCK value.');
}

const isClause = (c: Cursor): boolean => c.is('ALGORITHM') || c.is('LOCK');

function parseClause(c: Cursor, clause: MysqlClause): void {
  if (c.eat('ALGORITHM')) clause.algorithm = parseEnumClause(c, ['DEFAULT', 'INSTANT', 'INPLACE', 'COPY'] as const);
  else {
    c.expect('LOCK');
    clause.lock = parseEnumClause(c, ['DEFAULT', 'NONE', 'SHARED', 'EXCLUSIVE'] as const);
  }
}

type Ddl = Pick<Statement, 'ops' | 'unchecked'> & { mysqlAlter: MysqlAlter };

/** tokens: the whole statement, starting with ALTER TABLE. */
export function parseAlterTable(tokens: Token[], end: number): Ddl {
  const c0 = new Cursor(tokens, end);
  c0.expect('ALTER', 'TABLE');
  const table = c0.name();
  if (c0.done) c0.fail('ALTER TABLE has no action.');

  const alter: MysqlAlter = {
    table,
    clause: {},
    style: 'alter',
    head: { start: tokens[0]!.start, end: c0.previousEnd },
    parts: [],
  };
  const out: Ddl = { ops: [], unchecked: [], mysqlAlter: alter };
  for (const part of splitTopLevel(c0.rest())) {
    const partEnd = part[part.length - 1]?.end ?? end;
    const c = new Cursor(part, partEnd);
    if (c.done) c.fail('Empty ALTER TABLE action.');
    let start = c.offset;
    if (isClause(c)) {
      parseClause(c, alter.clause);
      if (c.done) continue;
      start = c.offset;
    } else parseAction(c, table, out);
    // Partitioning follows the last action without a comma.
    if (c.is('PARTITION', 'BY') || c.is('REMOVE', 'PARTITIONING')) parseAction(c, table, out);
    if (!c.done) c.fail('Unexpected text in ALTER TABLE action.');
    alter.parts.push({ start, end: partEnd });
  }
  // Dropping and adding the primary key together is an online rebuild. Dropping it alone is a copy.
  const adds = out.ops.some((op) => op.op === 'mysql_other' && op.index?.kind === 'primary');
  if (adds) for (const op of out.ops) if (op.op === 'mysql_other' && op.dropsIndex === 'PRIMARY') op.class = 'online-rebuild';
  return out;
}

/** CREATE INDEX and DROP INDEX, which the server runs as ALTER TABLE. */
export function parseIndexStatement(tokens: Token[], end: number): Ddl {
  const c = new Cursor(tokens, end);
  const offset = c.offset;
  const ops: DdlOp[] = [];
  let table: string;
  if (c.eat('DROP', 'INDEX')) {
    const name = c.ident();
    c.expect('ON');
    table = c.name();
    ops.push(
      name.toUpperCase() === 'PRIMARY'
        ? { op: 'mysql_other', label: 'DROP PRIMARY KEY', class: 'copy', dropsIndex: 'PRIMARY', offset }
        : { op: 'mysql_other', label: 'DROP INDEX', class: 'metadata-inplace', dropsIndex: name, offset },
    );
  } else {
    c.expect('CREATE');
    const kind = c.eat('UNIQUE') ? 'unique' : c.eat('FULLTEXT') ? 'fulltext' : c.eat('SPATIAL') ? 'spatial' : 'index';
    c.expect('INDEX');
    const name = c.ident();
    if (c.eat('USING')) c.ident();
    c.expect('ON');
    table = c.name();
    const index = { ...parseIndexTail(c, kind), name };
    ops.push({ op: 'mysql_other', label: 'ADD INDEX', class: indexClass(index), index, offset });
  }
  const alter: MysqlAlter = {
    table,
    clause: {},
    style: 'index',
    head: { start: tokens[0]!.start, end: c.previousEnd },
    parts: [],
  };
  while (isClause(c)) parseClause(c, alter.clause);
  if (!c.done) c.fail('Unexpected text after the index definition.');
  return { ops, unchecked: [], mysqlAlter: alter };
}

/** OPTIMIZE TABLE is ALTER TABLE ... FORCE for InnoDB. */
export function parseOptimizeTable(tokens: Token[], end: number): Ddl[] {
  const c = new Cursor(tokens, end);
  const offset = c.offset;
  c.expect('OPTIMIZE');
  if (!c.eat('LOCAL')) c.eat('NO_WRITE_TO_BINLOG');
  if (!c.eat('TABLES')) c.expect('TABLE');
  const out: Ddl[] = [];
  do {
    const table = c.name();
    const range = { start: offset, end };
    out.push({
      ops: [{ op: 'mysql_other', label: 'OPTIMIZE TABLE', class: 'online-rebuild', offset }],
      unchecked: [],
      mysqlAlter: { table, clause: {}, style: 'optimize', head: range, parts: [] },
    });
  } while (c.eat(','));
  if (!c.done) c.fail('Unexpected text after OPTIMIZE TABLE.');
  return out;
}

type OtherOp = Extract<DdlOp, { op: 'mysql_other' }>;

function parseAction(c: Cursor, table: string, { ops, unchecked }: Ddl): void {
  const offset = c.offset;
  const other = (label: string, cls: MysqlDdlClass, extra: Partial<OtherOp> = {}): void => {
    ops.push({ op: 'mysql_other', label, class: cls, offset, ...extra });
  };
  const pushKey = (key: KeyDef, at: number): void => {
    ops.push({ op: 'mysql_other', ...key, offset: at });
  };

  if (c.eat('ADD')) {
    if (c.eat('PARTITION')) {
      // With a count the table is HASH or KEY partitioned, and rows move.
      const count = c.eat('PARTITIONS');
      if (count) c.next();
      else c.group();
      return other('ADD PARTITION', count ? 'shared' : 'metadata-inplace');
    }
    const explicitColumn = c.eat('COLUMN');
    if (!explicitColumn) {
      const key = parseKeyDef(c);
      if (key) return pushKey(key, offset);
    }
    if (c.is('(')) {
      const inner = c.group();
      for (const part of splitTopLevel(inner)) {
        const pc = new Cursor(part, part[part.length - 1]?.end ?? offset);
        const at = pc.offset;
        const key = parseKeyDef(pc);
        if (key) pushKey(key, at);
        else addColumn(pc, table, ops, at);
        if (!pc.done) pc.fail('Unexpected text in column definition.');
      }
      return;
    }
    addColumn(c, table, ops, offset);
    return;
  }

  if (c.eat('DROP')) {
    if (c.eat('PRIMARY', 'KEY')) return other('DROP PRIMARY KEY', 'copy', { dropsIndex: 'PRIMARY' });
    if (c.eat('INDEX') || c.eat('KEY')) {
      return other('DROP INDEX', 'metadata-inplace', { dropsIndex: c.ident() });
    }
    if (c.is('CHECK') || c.is('FOREIGN', 'KEY') || c.is('CONSTRAINT')) {
      const check = c.eat('CHECK');
      if (!check && !c.eat('CONSTRAINT')) c.expect('FOREIGN', 'KEY');
      // DROP CONSTRAINT works for every kind, so it can also drop a unique key.
      return other('DROP CONSTRAINT', check ? 'metadata' : 'metadata-inplace', { dropsIndex: c.ident() });
    }
    if (c.eat('PARTITION')) {
      nameList(c);
      ops.push({ op: 'drop_data', what: 'DROP PARTITION', offset });
      return other('DROP PARTITION', 'metadata-inplace');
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
      ...(position ? { position: position.position } : {}),
      ...(position?.after !== undefined ? { after: position.after } : {}),
    });
    pushInline(def, column, ops, offset);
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
      return other('RENAME INDEX', 'metadata-inplace');
    }
    if (!c.eat('TO')) c.eat('AS');
    ops.push({ op: 'rename_table', from: table, to: c.name(), offset });
    return;
  }

  if (c.eat('ALTER')) {
    if (c.eat('INDEX')) {
      c.ident();
      if (!c.eat('VISIBLE')) c.expect('INVISIBLE');
      return other('ALTER INDEX', 'metadata-inplace');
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
    if (c.eat('COLLATE')) collationName(c);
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
    ops.push({ op: 'drop_data', what: 'TRUNCATE PARTITION', offset });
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

  if (c.is('ANALYZE', 'PARTITION') || c.is('CHECK', 'PARTITION')) {
    c.next();
    c.next();
    nameList(c);
    return other('ANALYZE PARTITION', 'metadata');
  }
  if (c.eat('OPTIMIZE', 'PARTITION')) {
    nameList(c);
    // The manual: this rebuilds the entire table, and ALGORITHM / LOCK are ignored.
    return other('OPTIMIZE PARTITION', 'copy');
  }
  if (c.eat('EXCHANGE', 'PARTITION')) {
    c.ident();
    c.expect('WITH', 'TABLE');
    c.name();
    if (c.eat('WITH') || c.eat('WITHOUT')) c.expect('VALIDATION');
    unchecked.push({ offset, what: 'EXCHANGE PARTITION' });
    return;
  }
  if (c.is('DISCARD') || c.is('IMPORT')) {
    const what = `${c.next().text} TABLESPACE`;
    if (c.eat('PARTITION')) nameList(c);
    c.expect('TABLESPACE');
    unchecked.push({ offset, what });
    return;
  }

  // One or more table options, separated by spaces.
  let matched = false;
  while (!c.done) {
    const at = c.offset;
    const option = parseTableOption(c);
    if (!option) break;
    matched = true;
    ops.push({
      op: 'mysql_other',
      label: option.label,
      class: option.class,
      offset: at,
      ...(option.compressed !== undefined ? { compressed: option.compressed } : {}),
    });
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
  ops.push({
    op: 'add_column',
    table,
    column,
    type: def.type,
    offset,
    ...parsePosition(c),
    ...(def.expressionDefault ? { expressionDefault: true } : {}),
  });
  pushInline(def, column, ops, offset);
}

function pushInline(def: ColumnDef, column: string, ops: DdlOp[], offset: number): void {
  const index = inlineIndex(def, column);
  if (index) ops.push({ op: 'mysql_other', label: index.kind === 'primary' ? 'ADD PRIMARY KEY' : 'ADD INDEX', class: indexClass(index), index, offset });
  if (def.inlineCheck) ops.push({ op: 'mysql_other', label: 'ADD CHECK', class: 'copy', offset });
}

function inlineIndex(def: ColumnDef, column: string): IndexDef | undefined {
  if (!def.inlineKey) return undefined;
  return { kind: def.inlineKey, name: def.inlineKey === 'primary' ? 'PRIMARY' : column, columns: [column.toLowerCase()] };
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
  const temporary = c.eat('TEMPORARY');
  c.expect('TABLE');
  const ifNotExists = c.eat('IF', 'NOT', 'EXISTS');
  const table = c.name();
  const columns = new Map<string, ColumnType>();
  const indexes: IndexDef[] = [];
  if (!c.is('(') || c.peek(1)?.text === 'LIKE' || c.peek(1)?.text === 'SELECT') return undefined;
  for (const part of splitTopLevel(c.group())) {
    const pc = new Cursor(part, part[part.length - 1]?.end ?? offset);
    const key = parseKeyDef(pc);
    if (key?.index) indexes.push(key.index);
    if (!key) {
      const name = pc.ident();
      const def = parseColumnDef(pc);
      columns.set(name.toLowerCase(), def.type);
      const index = inlineIndex(def, name);
      if (index) indexes.push(index);
    }
    if (!pc.done) pc.fail('Unexpected text in column definition.');
  }
  let charset: string | undefined;
  let compressed = false;
  while (!c.done && !c.is('PARTITION')) {
    c.eat(',');
    const option = parseTableOption(c);
    if (!option) return undefined;
    charset = option.charset ?? charset;
    compressed = option.compressed ?? compressed;
  }
  if (!c.done) parsePartitionBy(c);
  if (!c.done) c.fail('Unexpected text after CREATE TABLE.');
  return {
    op: 'create_table',
    table,
    ifNotExists,
    columns,
    indexes,
    offset,
    ...(temporary ? { temporary } : {}),
    ...(charset ? { charset } : {}),
    ...(compressed ? { compressed } : {}),
  };
}
