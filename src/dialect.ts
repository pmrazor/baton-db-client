// How SQL is written for each database: quotes, literals and the few statements that differ. No connection here.

import type { Kind, Value } from "./driver.ts";

export interface Dialect {
  kind: Kind;
  /** For people. */
  label: string;
  port: number;
  user: string;
  /** Whether a connection has to name a database. */
  needsDatabase: boolean;
  quoteName(name: string): string;
  /** `binary`: a value of a column with bytes, which are shown as `0x…`; in SQLite, of any that doesn't say what it holds. */
  quoteValue(value: Value, binary?: boolean): string;
  /** Whether a name can be written without quotes. */
  plainName(name: string): boolean;
  /** How the server reads a name that is written without quotes. */
  foldName(name: string): string;
  /** A condition: the column's value, as text, has `value` in it, whatever the case. */
  contains(column: string, value: string): string;
  /** Adds a row of default values. */
  insertDefaults(table: string): string;
  /** A condition: the column still has the value that was read, as the server gave it. */
  same(column: string, before: string): string;
  /** Runs before each statement of a read-only connection, or `null` if the whole connection is read-only. */
  beginReadOnly: string | null;
  /** Runs before reading a table as a whole, where that takes more than one statement. */
  beginExport: string | null;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const utf8 = new TextEncoder();

const POSTGRES_RESERVED = new Set(
  `all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create current_date current_role
  current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign from grant
  group having in initially intersect into lateral leading limit localtime localtimestamp not null offset on only or order placing
  primary references returning select session_user some symmetric table then to trailing true union unique user using variadic when
  where window with authorization binary collation concurrently cross freeze full ilike inner is isnull join left like natural
  notnull outer overlaps right similar tablesample verbose`.split(/\s+/),
);

const MYSQL_RESERVED = new Set(
  `accessible add all alter analyze and as asc asensitive before between bigint binary blob both by call cascade case change char
  character check collate column condition constraint continue convert create cross cube cume_dist current_date current_time
  current_timestamp current_user cursor database databases day_hour day_microsecond day_minute day_second dec decimal declare default
  delayed delete dense_rank desc describe deterministic distinct distinctrow div double drop dual each else elseif empty enclosed
  escaped except exists exit explain false fetch first_value float float4 float8 for force foreign from fulltext function generated get
  grant group grouping groups having high_priority hour_microsecond hour_minute hour_second if ignore in index infile inner inout
  insensitive insert int int1 int2 int3 int4 int8 integer intersect interval into io_after_gtids io_before_gtids is iterate join
  json_table key keys kill lag last_value lateral lead leading leave left like limit linear lines load localtime localtimestamp lock
  long longblob longtext loop low_priority master_bind master_ssl_verify_server_cert match maxvalue mediumblob mediumint mediumtext
  middleint minute_microsecond minute_second mod modifies natural not no_write_to_binlog nth_value ntile null numeric of on optimize
  optimizer_costs option optionally or order out outer outfile over partition percent_rank precision primary procedure purge range
  rank read reads read_write real recursive references regexp release rename repeat replace require resignal restrict return revoke
  right rlike row row_number rows schema schemas second_microsecond select sensitive separator set show signal smallint spatial
  specific sql sqlexception sqlstate sqlwarning sql_big_result sql_calc_found_rows sql_small_result ssl starting stored straight_join
  system table terminated then tinyblob tinyint tinytext to trailing trigger true undo union unique unlock unsigned update usage use
  using utc_date utc_time utc_timestamp values varbinary varchar varcharacter varying virtual when where while window with write xor
  year_month zerofill`.split(/\s+/),
);

const SQLITE_RESERVED = new Set(
  `abort action add after all alter always analyze and as asc attach autoincrement before begin between by cascade case cast check collate
  column commit conflict constraint create cross current current_date current_time current_timestamp database default deferrable deferred
  delete desc detach distinct do drop each else end escape except exclude exclusive exists explain fail filter first following for foreign
  from full generated glob group groups having if ignore immediate in index indexed initially inner insert instead intersect into is isnull
  join key last left like limit match materialized natural no not nothing notnull null nulls of offset on or order others outer over
  partition plan pragma preceding primary query raise range recursive references regexp reindex release rename replace restrict returning
  right rollback row rows savepoint select set table temp temporary then ties to transaction trigger unbounded union unique update using
  vacuum values view virtual when where window with without`.split(/\s+/),
);

const postgres: Dialect = {
  kind: "postgres",
  label: "PostgreSQL",
  port: 5432,
  user: "postgres",
  needsDatabase: true,
  quoteName: (name) => `"${name.replaceAll('"', '""')}"`,
  // Read the same by the server whatever `standard_conforming_strings` is.
  quoteValue(value) {
    if (value === null) return "NULL";
    const quoted = `'${value.replaceAll("'", "''")}'`;
    return value.includes("\\") ? `E${quoted.replaceAll("\\", "\\\\")}` : quoted;
  },
  plainName: (name) => /^[a-z_][a-z0-9_$]*$/.test(name) && !POSTGRES_RESERVED.has(name),
  foldName: (name) => name.toLowerCase(),
  // `\` is what escapes in LIKE.
  contains: (column, value) => `${column}::text ILIKE ${postgres.quoteValue(`%${value.replace(/[\\%_]/g, "\\$&")}%`)}`,
  insertDefaults: (table) => `INSERT INTO ${table} DEFAULT VALUES`,
  // `format` gives a value the way it was sent to us; a cast to text differs for some types.
  same: (column, before) => `format('%s', ${column}) = ${postgres.quoteValue(before)}`,
  beginReadOnly: "BEGIN READ ONLY",
  beginExport: null,
};

const mysql: Dialect = {
  kind: "mysql",
  label: "MySQL",
  port: 3306,
  user: "root",
  needsDatabase: false,
  quoteName: (name) => `\`${name.replaceAll("`", "``")}\``,
  /**
   * Whether `\` escapes depends on the server's `sql_mode`, so a text with one is written in hex instead. With its character set,
   * so that it is text and not bytes.
   */
  quoteValue(value, binary) {
    if (value === null) return "NULL";
    if (binary && /^0x[0-9a-f]*$/i.test(value)) return value === "0x" ? "X''" : value;
    if (/[\\\0]/.test(value)) return `_utf8mb4 X'${hex(utf8.encode(value))}'`;
    return `'${value.replaceAll("'", "''")}'`;
  },
  plainName: (name) => /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) && !MYSQL_RESERVED.has(name.toLowerCase()),
  foldName: (name) => name,
  // `!` escapes, as what `\` does depends on `sql_mode`.
  contains: (column, value) => `CAST(${column} AS CHAR) LIKE ${mysql.quoteValue(`%${value.replace(/[!%_]/g, "!$&")}%`)} ESCAPE '!'`,
  insertDefaults: (table) => `INSERT INTO ${table} () VALUES ()`,
  // The text as the server sends it, compared byte for byte: `=` alone ignores case in most collations.
  same: (column, before) => `CAST(${column} AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin = ${mysql.quoteValue(before)}`,
  // The connection is read-only as a whole: a statement like CREATE would end a read-only transaction and run anyway.
  beginReadOnly: null,
  beginExport: null,
};

/** What SQLite reads as a number, the way we show them. */
const NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;

const sqlite: Dialect = {
  kind: "sqlite",
  label: "SQLite",
  port: 0,
  user: "",
  needsDatabase: false,
  quoteName: (name) => `"${name.replaceAll('"', '""')}"`,
  quoteValue(value, binary) {
    if (value === null) return "NULL";
    if (binary && /^0x([0-9a-f]{2})*$/i.test(value)) return `X'${value.slice(2)}'`;
    // A column without a type compares a number and a text with the same digits as different.
    if (binary && NUMBER.test(value)) return value;
    // SQL ends at a zero character.
    if (value.includes("\0")) return `CAST(X'${hex(utf8.encode(value))}' AS TEXT)`;
    return `'${value.replaceAll("'", "''")}'`;
  },
  plainName: (name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !SQLITE_RESERVED.has(name.toLowerCase()),
  foldName: (name) => name,
  contains: (column, value) => `CAST(${column} AS TEXT) LIKE ${sqlite.quoteValue(`%${value.replace(/[!%_]/g, "!$&")}%`)} ESCAPE '!'`,
  insertDefaults: (table) => `INSERT INTO ${table} DEFAULT VALUES`,
  // A number as a number: `1.0` and `1` are written the same here, but not by SQLite. A text byte for byte, whatever its collation.
  same(column, before) {
    const text = `CAST(${column} AS TEXT) = ${sqlite.quoteValue(before)} COLLATE BINARY`;
    return NUMBER.test(before) ? `(${text} OR typeof(${column}) = 'real' AND ${column} = ${before})` : text;
  },
  // The file is opened for reading only.
  beginReadOnly: null,
  beginExport: "BEGIN",
};

export const dialects: Record<Kind, Dialect> = { postgres, mysql, sqlite };

/** Connections saved before there was MySQL are PostgreSQL. */
export const dialectOf = (connection: { kind?: Kind }): Dialect => dialects[connection.kind ?? "postgres"];

export const tableName = (dialect: Dialect, schema: string, name: string): string => `${dialect.quoteName(schema)}.${dialect.quoteName(name)}`;
