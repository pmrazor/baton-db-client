// What a database holds: the tree in the side bar.

import type { Client } from "./driver.ts";
import { readMysqlColumns, readMysqlDatabase } from "./mysql-schema.ts";
import { readSqliteColumns, readSqliteDatabase } from "./sqlite-schema.ts";

export interface Column {
  name: string;
  type: string;
  notNull: boolean;
  primary: boolean;
}

export interface Relation {
  oid: string;
  name: string;
  /** `pg_class.relkind`: r table, p partitioned table, v view, m materialized view, f foreign table. */
  kind: string;
  /** About how many rows; negative if the server doesn't know yet. */
  rows: number;
  /** `null` if there were too many to load at once. */
  columns: Column[] | null;
}

export interface Schema {
  name: string;
  relations: Relation[];
}

export interface Database {
  /** The name and version of the server. */
  version: string;
  /** The schema that names without one are looked up in first: `public`, MySQL's current database, or SQLite's `main`. */
  home: string;
  others: string[];
  schemas: Schema[];
  /** There are more tables than are shown. */
  cut: boolean;
}

const MAX_RELATIONS = 4_000;
const MAX_COLUMNS = 8_000;

const columnsOf = (which: string): string => `
  SELECT a.attrelid, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
    EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey))
  FROM pg_attribute a
  WHERE a.attnum > 0 AND NOT a.attisdropped AND ${which}
  ORDER BY a.attrelid, a.attnum
  LIMIT ${MAX_COLUMNS + 1}`;

const toColumn = ([, name, type, notNull, primary]: (string | null)[]): Column => ({
  name: name ?? "",
  type: type ?? "",
  notNull: notNull === "t",
  primary: primary === "t",
});

const USER_SCHEMA = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'`;
const SHOWN = `c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition`;

export async function readDatabase(pg: Client): Promise<Database> {
  if (pg.kind === "mysql") return readMysqlDatabase(pg);
  if (pg.kind === "sqlite") return readSqliteDatabase(pg);
  const others = await pg.run(
    "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate AND datname <> current_database() ORDER BY 1 LIMIT 500",
  );
  const names = await pg.run(`SELECT n.nspname FROM pg_namespace n WHERE ${USER_SCHEMA} ORDER BY n.nspname <> 'public', 1 LIMIT 1000`);
  const found = await pg.run(`
    SELECT n.nspname, c.oid, c.relname, c.relkind, c.reltuples::bigint
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${SHOWN} AND ${USER_SCHEMA}
    ORDER BY 1, 3 LIMIT ${MAX_RELATIONS + 1}`);

  const schemas = new Map<string, Schema>(names.map(([name]) => [name!, { name: name!, relations: [] }]));
  const byOid = new Map<string, Relation>();
  for (const [schema, oid, name, kind, rows] of found.slice(0, MAX_RELATIONS)) {
    const relation: Relation = { oid: oid!, name: name!, kind: kind!, rows: Number(rows), columns: null };
    byOid.set(relation.oid, relation);
    schemas.get(schema!)?.relations.push(relation);
  }

  const columns = await pg.run(
    columnsOf(`a.attrelid IN (
      SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${SHOWN} AND ${USER_SCHEMA})`),
  );
  if (columns.length <= MAX_COLUMNS) {
    for (const relation of byOid.values()) relation.columns = [];
    for (const row of columns) byOid.get(row[0]!)?.columns?.push(toColumn(row));
  }
  return {
    version: pg.product,
    home: "public",
    others: others.map(([name]) => name!),
    schemas: [...schemas.values()],
    cut: found.length > MAX_RELATIONS,
  };
}

export async function readColumns(pg: Client, oid: string): Promise<Column[]> {
  if (pg.kind === "mysql") return readMysqlColumns(pg, oid);
  if (pg.kind === "sqlite") return readSqliteColumns(pg, oid);
  return (await pg.run(columnsOf(`a.attrelid = ${Number(oid)}`))).map(toColumn);
}
