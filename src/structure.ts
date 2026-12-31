// All about one table or view: for its structure, and for changing its rows.

import { dialects, tableName as nameOf } from "./dialect.ts";
import type { Client, Value } from "./driver.ts";
import type { EditColumn } from "./edit.ts";
import { readMysqlStructure } from "./mysql-schema.ts";
import { readSqliteStructure } from "./sqlite-schema.ts";

const { quoteName, quoteValue } = dialects.postgres;
const tableName = (schema: string, name: string): string => nameOf(dialects.postgres, schema, name);

export interface FullColumn extends EditColumn {
  default: string | null;
  /** `a` always, `d` by default, or empty. */
  identity: string;
  /** `s` stored, `v` virtual, or empty. */
  generated: string;
  comment: string | null;
  /** Its place in the primary key, counted from 1. */
  key: number | null;
  /** SQLite's `rowid`: no column of the table, but it finds a row again where there is no key. */
  implicit?: boolean;
}

export interface Constraint {
  name: string;
  kind: string;
  definition: string;
  /** The other table of a foreign key. */
  table: { schema: string; name: string } | null;
  /** The columns of a key in the table that has it; for one that refers to this table, those of the other table. */
  columns: string[];
  /** The columns that a foreign key refers to, in the same order. */
  references: string[];
  /** Deleting a row there deletes those that refer to it. */
  cascades: boolean;
}

export interface Structure {
  oid: string;
  schema: string;
  name: string;
  kind: string;
  comment: string | null;
  /** The SELECT of a view, or how a table is partitioned. */
  definition: string | null;
  columns: FullColumn[];
  constraints: Constraint[];
  /** Foreign keys of others that refer to it. */
  incoming: Constraint[];
  indexes: { name: string; definition: string; ofConstraint: boolean }[];
  triggers: { name: string; definition: string }[];
  /** SQL that makes it again, where the server writes it. */
  create?: string;
}

export async function readStructure(pg: Client, schema: string, name: string): Promise<Structure | null> {
  if (pg.kind === "mysql") return readMysqlStructure(pg, schema, name);
  if (pg.kind === "sqlite") return readSqliteStructure(pg, schema, name);
  const major = Number.parseInt(pg.version, 10) || 0;
  const [found] = await pg.run(`
    SELECT c.oid, c.relkind, obj_description(c.oid, 'pg_class'),
      CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid, true) WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${quoteValue(schema)} AND c.relname = ${quoteValue(name)} AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`);
  if (!found) return null;
  const oid = String(Number(found[0]));
  const columns = await pg.run(`
    SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attidentity,
      ${major >= 12 ? "a.attgenerated" : "''"}, col_description(a.attrelid, a.attnum), t.typcategory = 'S',
      (SELECT k.place FROM pg_index i, unnest(i.indkey::int2[]) WITH ORDINALITY k (num, place)
        WHERE i.indrelid = a.attrelid AND i.indisprimary AND k.num = a.attnum)
    FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = ${oid} AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attnum`);
  const constraints = (own: boolean): Promise<Value[][]> =>
    pg.run(`
    SELECT o.conname, o.contype, pg_get_constraintdef(o.oid, true), n.nspname, c.relname, o.confdeltype = 'c',
      ${["conkey", "confkey"].map((list) => `array_to_json(ARRAY(SELECT a.attname FROM unnest(o.${list}) WITH ORDINALITY k (num, place)
        JOIN pg_attribute a ON a.attrelid = o.${list === "conkey" ? "conrelid" : "confrelid"} AND a.attnum = k.num ORDER BY k.place))`).join(", ")}
    FROM pg_constraint o LEFT JOIN pg_class c ON c.oid = o.${own ? "confrelid" : "conrelid"} LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE o.${own ? "conrelid" : "confrelid"} = ${oid} AND o.contype IN (${own ? "'p', 'u', 'x', 'c', 'f'" : "'f'"})
    ORDER BY array_position(ARRAY['p', 'u', 'x', 'c', 'f'], o.contype::text), 1 LIMIT 500`);
  const toConstraint = ([conname, kind, definition, otherSchema, other, cascades, columns, references]: Value[]): Constraint => ({
    name: conname!,
    kind: kind!,
    definition: definition!,
    table: other === null ? null : { schema: otherSchema!, name: other },
    cascades: cascades === "t",
    columns: JSON.parse(columns ?? "[]"),
    references: JSON.parse(references ?? "[]"),
  });
  const own = await constraints(true);
  const incoming = await constraints(false);
  const indexes = await pg.run(`
    SELECT c.relname, pg_get_indexdef(i.indexrelid), EXISTS (SELECT 1 FROM pg_constraint o WHERE o.conindid = i.indexrelid AND o.contype IN ('p', 'u', 'x'))
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = ${oid} ORDER BY i.indisprimary DESC, 1 LIMIT 500`);
  const triggers = await pg.run(`SELECT tgname, pg_get_triggerdef(oid, true) FROM pg_trigger WHERE tgrelid = ${oid} AND NOT tgisinternal ORDER BY 1 LIMIT 500`);
  return {
    oid,
    schema,
    name,
    kind: found[1]!,
    comment: found[2],
    definition: found[3],
    columns: columns.map(([column, type, notNull, value, identity, generated, comment, text, key]) => ({
      name: column!,
      type: type!,
      notNull: notNull === "t",
      default: value,
      identity: identity ?? "",
      generated: generated ?? "",
      comment,
      text: text === "t",
      key: key === null ? null : Number(key),
      fixed: Boolean(generated) || identity === "a",
    })),
    constraints: own.map(toConstraint),
    incoming: incoming.map(toConstraint),
    indexes: indexes.map(([index, definition, ofConstraint]) => ({ name: index!, definition: definition!, ofConstraint: ofConstraint === "t" })),
    triggers: triggers.map(([trigger, definition]) => ({ name: trigger!, definition: definition! })),
  };
}

/** The columns of the primary key, in its order. */
export const keyOf = (structure: Structure): FullColumn[] => structure.columns.filter((one) => one.key !== null).sort((a, b) => a.key! - b.key!);

/** SQL that makes the table again. For PostgreSQL, put together from the catalog, as the server has no function for it. */
export function createSql(structure: Structure): string {
  if (structure.create !== undefined) return structure.create;
  const { kind, definition } = structure;
  const table = tableName(structure.schema, structure.name);
  const parts: string[] = [];
  if (kind === "v" || kind === "m") {
    parts.push(`CREATE ${kind === "m" ? "MATERIALIZED " : ""}VIEW ${table} AS\n${(definition ?? "").replace(/;\s*$/, "")};`);
  } else {
    const lines = structure.columns.map((column) => {
      let line = `  ${quoteName(column.name)} ${column.type}`;
      if (column.generated) line += ` GENERATED ALWAYS AS (${column.default})${column.generated === "s" ? " STORED" : " VIRTUAL"}`;
      else if (column.identity) line += ` GENERATED ${column.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
      else if (column.default !== null) line += ` DEFAULT ${column.default}`;
      return column.notNull ? `${line} NOT NULL` : line;
    });
    for (const one of structure.constraints) lines.push(`  CONSTRAINT ${quoteName(one.name)} ${one.definition}`);
    const foreign = kind === "f" ? "FOREIGN " : "";
    parts.push(`CREATE ${foreign}TABLE ${table} (\n${lines.join(",\n")}\n)${kind === "p" ? ` PARTITION BY ${definition}` : ""};`);
  }
  for (const index of structure.indexes) if (!index.ofConstraint) parts.push(`${index.definition};`);
  for (const trigger of structure.triggers) parts.push(`${trigger.definition};`);
  const what = kind === "v" ? "VIEW" : kind === "m" ? "MATERIALIZED VIEW" : kind === "f" ? "FOREIGN TABLE" : "TABLE";
  if (structure.comment !== null) parts.push(`COMMENT ON ${what} ${table} IS ${quoteValue(structure.comment)};`);
  for (const column of structure.columns) {
    if (column.comment !== null) parts.push(`COMMENT ON COLUMN ${table}.${quoteName(column.name)} IS ${quoteValue(column.comment)};`);
  }
  return `${parts.join("\n\n")}\n`;
}
