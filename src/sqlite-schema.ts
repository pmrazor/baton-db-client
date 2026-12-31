// What a SQLite file holds, read from sqlite_master and pragmas: the same shapes as for PostgreSQL. Its tables are in the schema `main`.

import { dialects } from "./dialect.ts";
import type { Client, Value } from "./driver.ts";
import type { Column, Database, Relation } from "./schema.ts";
import { affinityOf } from "./sqlite.ts";
import type { Constraint, FullColumn, Structure } from "./structure.ts";

const { quoteName, quoteValue } = dialects.sqlite;
const HOME = "main";
const MAX_RELATIONS = 4_000;
const MAX_COLUMNS = 8_000;

/** Tables that belong to a full-text or other virtual table are of no interest by themselves. */
const kindOf = (type: Value): string => (type === "view" ? "v" : type === "virtual" ? "f" : "r");

const toColumn = ([, name, type, notNull, key]: Value[]): Column => ({ name: name ?? "", type: type ?? "", notNull: notNull === "1", primary: key !== "0" });

/** `hidden` is 1 for what a virtual table takes as parameters. */
const columnsSql = (from: string): string => `
  SELECT m.name, p.name, p.type, p."notnull", p.pk FROM ${from} JOIN pragma_table_xinfo(m.name) p WHERE p.hidden <> 1 LIMIT ${MAX_COLUMNS + 1}`;

export async function readSqliteDatabase(client: Client): Promise<Database> {
  const found = await client.run(`
    SELECT name, type FROM pragma_table_list
    WHERE schema = '${HOME}' AND type <> 'shadow' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' ORDER BY name COLLATE NOCASE LIMIT ${MAX_RELATIONS + 1}`);
  const relations = found.slice(0, MAX_RELATIONS).map(([name, type]): Relation => ({ oid: name!, name: name!, kind: kindOf(type), rows: -1, columns: null }));
  const byName = new Map(relations.map((one) => [one.name, one]));
  const read = async (from: string): Promise<boolean> => {
    const columns = await client.run(columnsSql(from));
    if (columns.length > MAX_COLUMNS) return false;
    for (const row of columns) (byName.get(row[0]!) ?? { columns: [] as Column[] }).columns?.push(toColumn(row));
    return true;
  };
  for (const one of relations) one.columns = [];
  try {
    if (!(await read("sqlite_master m"))) for (const one of relations) one.columns = null;
  } catch {
    // One view of a table that is gone is enough to fail for all: each by itself.
    for (const [i, one] of relations.entries()) {
      one.columns = i < 500 ? [] : null;
      if (one.columns) await read(`(SELECT ${quoteValue(one.name)} AS name) m`).catch(() => {});
    }
  }
  return { version: client.product, home: HOME, others: [], schemas: [{ name: HOME, relations }], cut: found.length > MAX_RELATIONS };
}

export async function readSqliteColumns(client: Client, name: string): Promise<Column[]> {
  return (await client.run(columnsSql(`(SELECT ${quoteValue(name)} AS name) m`))).map(toColumn);
}

const list = (names: string[]): string => names.map(quoteName).join(", ");
const rules = (update: Value, remove: Value): string => [remove !== "NO ACTION" ? ` ON DELETE ${remove}` : "", update !== "NO ACTION" ? ` ON UPDATE ${update}` : ""].join("");

/** The columns of a table's primary key, in its order. */
const keyColumns = async (client: Client, name: string): Promise<string[]> =>
  (await client.run(`SELECT name FROM pragma_table_info(${quoteValue(name)}) WHERE pk > 0 ORDER BY pk`)).map(([column]) => column!);

/** The foreign keys of the tables that `where` is true for, by the table that has them. */
async function foreignKeys(client: Client, where: string): Promise<{ owner: string; key: Constraint }[]> {
  const parts = await client.run(`
    SELECT m.name, f.id, f."from", f."to", f.on_update, f.on_delete, coalesce((SELECT o.name FROM sqlite_master o WHERE o.type = 'table' AND o.name = f."table" COLLATE NOCASE), f."table")
    FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f WHERE m.type = 'table' AND ${where} ORDER BY m.name, f.id, f.seq LIMIT 2000`);
  const keys = new Map<string, { owner: string; key: Constraint; rules: string }>();
  for (const [owner, id, from, to, update, remove, other] of parts) {
    const at = JSON.stringify([owner, id]);
    const one = keys.get(at) ?? { owner: owner!, rules: rules(update, remove), key: { name: "", kind: "f", definition: "", table: { schema: HOME, name: other! }, cascades: remove === "CASCADE", columns: [], references: [] } };
    keys.set(at, one);
    one.key.columns.push(from!);
    if (to !== null) one.key.references.push(to);
  }
  const all = [...keys.entries()].map(([, one]) => one);
  const used = new Set<string>();
  for (const { owner, key, rules } of all) {
    // `REFERENCES other` without columns means its primary key.
    if (!key.references.length) key.references = await keyColumns(client, key.table!.name);
    // They have no names of their own.
    let name = `${key.columns.join(", ")} → ${key.table!.name}`;
    for (let i = 2; used.has(`${owner}/${name}`); i++) name = `${key.columns.join(", ")} → ${key.table!.name} (${i})`;
    used.add(`${owner}/${name}`);
    key.name = name;
    key.definition = `FOREIGN KEY (${list(key.columns)}) REFERENCES ${quoteName(key.table!.name)} (${list(key.references)})${rules}`;
  }
  return all;
}

export async function readSqliteStructure(client: Client, schema: string, name: string): Promise<Structure | null> {
  const named = quoteValue(name);
  const [found] = await client.run(`SELECT type, wr FROM pragma_table_list WHERE schema = ${quoteValue(schema)} AND name = ${named}`);
  if (!found) return null;
  const kind = kindOf(found[0]);
  const own = await client.run(`SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ${named} COLLATE NOCASE AND sql IS NOT NULL ORDER BY name`);
  const created = own.find(([type, one]) => (type === "table" || type === "view") && one === name)?.[2] ?? "";

  const rows = await client.run(`SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(${named}) WHERE hidden <> 1`);
  const keys = rows.filter((row) => row[4] !== "0").length;
  const columns = rows.map(([column, type, notNull, value, pk, hidden]): FullColumn => {
    // It is the row's own number, which SQLite gives.
    const alias = kind === "r" && keys === 1 && pk === "1" && found[1] === "0" && /^integer$/i.test(type ?? "");
    const affinity = affinityOf(type ?? "");
    return {
      name: column!,
      type: type ?? "",
      notNull: notNull === "1" || alias,
      default: value,
      identity: alias ? "d" : "",
      generated: hidden === "2" ? "v" : hidden === "3" ? "s" : "",
      comment: null,
      text: affinity === "text",
      key: pk === "0" ? null : Number(pk),
      fixed: hidden === "2" || hidden === "3",
      // Also those without a type: what is typed would change what kind of value it is.
      binary: affinity === "blob",
    };
  });
  // Without a key, the number that each row has anyway finds it again.
  if (kind === "r" && !keys && found[1] === "0" && !columns.some((one) => /^rowid$/i.test(one.name))) {
    columns.unshift({ name: "rowid", type: "INTEGER", notNull: true, default: null, identity: "a", generated: "", comment: null, text: false, key: 1, fixed: true, implicit: true });
  }

  const constraints: Constraint[] = [];
  const primary = columns.filter((one) => one.key !== null && !one.implicit).sort((a, b) => a.key! - b.key!).map((one) => one.name);
  const constraint = (label: string, letter: string, of: string[]): Constraint => ({ name: `${label} (${of.join(", ")})`, kind: letter, definition: `${label} (${list(of)})`, table: null, cascades: false, columns: of, references: [] });
  if (primary.length) constraints.push(constraint("PRIMARY KEY", "p", primary));
  let incoming: Constraint[] = [];
  if (kind === "r") {
    const unique = new Map<string, string[]>();
    for (const [index, column] of await client.run(`
      SELECT l.name, i.name FROM pragma_index_list(${named}) l JOIN pragma_index_info(l.name) i WHERE l.origin = 'u' ORDER BY l.seq DESC, i.seqno`)) {
      unique.set(index!, [...(unique.get(index!) ?? []), column ?? "…"]);
    }
    for (const of of unique.values()) constraints.push(constraint("UNIQUE", "u", of));
    constraints.push(...(await foreignKeys(client, `m.name = ${named}`)).map((one) => one.key));
    incoming = (await foreignKeys(client, `f."table" = ${named} COLLATE NOCASE`)).map(({ owner, key }) => ({ ...key, table: { schema: HOME, name: owner } }));
  }
  const of = (type: string): { name: string; definition: string }[] => own.filter((one) => one[0] === type).map(([, one, sql]) => ({ name: one!, definition: sql! }));
  const indexes = of("index").map((one) => ({ ...one, ofConstraint: false }));
  const triggers = of("trigger");
  return {
    oid: name, schema, name, kind, comment: null, definition: null, columns, constraints, incoming, indexes, triggers,
    create: `${[created, ...indexes.map((one) => one.definition), ...triggers.map((one) => one.definition)].map((one) => `${one};`).join("\n\n")}\n`,
  };
}

