// What a MySQL server holds, read from information_schema: the same shapes as for PostgreSQL. In MySQL a database is a schema.

import { dialects, tableName } from "./dialect.ts";
import type { Client, Value } from "./driver.ts";
import type { Column, Database, Relation, Schema } from "./schema.ts";
import type { Constraint, FullColumn, Structure } from "./structure.ts";

const { quoteName, quoteValue } = dialects.mysql;
const SYSTEM = "('mysql', 'information_schema', 'performance_schema', 'sys')";
const MAX_RELATIONS = 4_000;
const MAX_COLUMNS = 8_000;

const TEXT_TYPES = new Set(["char", "varchar", "tinytext", "text", "mediumtext", "longtext", "enum", "set"]);
const BINARY_TYPES = new Set([
  "binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob", "bit", "vector", "geometry", "point", "linestring", "polygon",
  "multipoint", "multilinestring", "multipolygon", "geometrycollection", "geomcollection",
]);

/** A table's name as one text. */
const idOf = (schema: string, name: string): string => JSON.stringify([schema, name]);

const toColumn = ([, , name, type, nullable, key]: Value[]): Column => ({ name: name ?? "", type: type ?? "", notNull: nullable === "NO", primary: key === "PRI" });

const columnsSql = (where: string): string => `
  SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY FROM information_schema.COLUMNS
  WHERE ${where} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION LIMIT ${MAX_COLUMNS + 1}`;

export async function readMysqlDatabase(client: Client): Promise<Database> {
  const [[home]] = await client.run("SELECT DATABASE()");
  const names = await client.run(`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ${SYSTEM} ORDER BY SCHEMA_NAME LIMIT 1000`);
  const found = await client.run(`
    SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS FROM information_schema.TABLES
    WHERE TABLE_SCHEMA NOT IN ${SYSTEM} ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT ${MAX_RELATIONS + 1}`);
  const schemas = new Map<string, Schema>(names.map(([name]) => [name!, { name: name!, relations: [] }]));
  const byId = new Map<string, Relation>();
  for (const [schema, name, type, rows] of found.slice(0, MAX_RELATIONS)) {
    const relation: Relation = { oid: idOf(schema!, name!), name: name!, kind: type === "BASE TABLE" ? "r" : "v", rows: rows === null ? -1 : Number(rows), columns: null };
    byId.set(relation.oid, relation);
    schemas.get(schema!)?.relations.push(relation);
  }
  const columns = await client.run(columnsSql(`TABLE_SCHEMA NOT IN ${SYSTEM}`));
  if (columns.length <= MAX_COLUMNS) {
    for (const relation of byId.values()) relation.columns = [];
    for (const row of columns) byId.get(idOf(row[0]!, row[1]!))?.columns?.push(toColumn(row));
  }
  const list = [...schemas.values()];
  // The connection's own database first.
  list.sort((a, b) => Number(b.name === home) - Number(a.name === home));
  return { version: client.product, home: home ?? "", others: [], schemas: list, cut: found.length > MAX_RELATIONS };
}

export async function readMysqlColumns(client: Client, oid: string): Promise<Column[]> {
  const [schema, name] = JSON.parse(oid) as [string, string];
  return (await client.run(columnsSql(`TABLE_SCHEMA = ${quoteValue(schema)} AND TABLE_NAME = ${quoteValue(name)}`))).map(toColumn);
}

const list = (names: string[]): string => names.map(quoteName).join(", ");

/** ON DELETE and ON UPDATE, where they aren't what they are by default. */
const rules = (update: Value, remove: Value): string =>
  [remove && !["RESTRICT", "NO ACTION"].includes(remove) ? ` ON DELETE ${remove}` : "", update && !["RESTRICT", "NO ACTION"].includes(update) ? ` ON UPDATE ${update}` : ""].join("");

export async function readMysqlStructure(client: Client, schema: string, name: string): Promise<Structure | null> {
  const where = `TABLE_SCHEMA = ${quoteValue(schema)} AND TABLE_NAME = ${quoteValue(name)}`;
  const [found] = await client.run(`SELECT TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES WHERE ${where}`);
  if (!found) return null;
  const kind = found[0] === "BASE TABLE" ? "r" : "v";
  const table = tableName(dialects.mysql, schema, name);

  const keyPlaces = new Map((await client.run(`SELECT COLUMN_NAME, SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE ${where} AND INDEX_NAME = 'PRIMARY'`)).map(([column, place]) => [column!, Number(place)]));
  const columns = (
    await client.run(`
      SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, GENERATION_EXPRESSION, COLUMN_COMMENT, DATA_TYPE
      FROM information_schema.COLUMNS WHERE ${where} ORDER BY ORDINAL_POSITION`)
  ).map(([column, type, nullable, value, extra, expression, comment, dataType]): FullColumn => {
    const generated = /GENERATED/i.test(extra ?? "") && expression ? (/VIRTUAL/i.test(extra!) ? "v" : "s") : "";
    return {
      name: column!,
      type: type!,
      notNull: nullable === "NO",
      default: generated ? expression : value,
      identity: /auto_increment/i.test(extra ?? "") ? "d" : "",
      generated,
      comment: comment || null,
      text: TEXT_TYPES.has(dataType ?? ""),
      key: keyPlaces.get(column!) ?? null,
      fixed: Boolean(generated),
      binary: BINARY_TYPES.has(dataType ?? ""),
    };
  });

  // One row for each column of each constraint.
  const parts = await client.run(`
    SELECT c.CONSTRAINT_NAME, c.CONSTRAINT_TYPE, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME,
      r.UPDATE_RULE, r.DELETE_RULE
    FROM information_schema.TABLE_CONSTRAINTS c
      LEFT JOIN information_schema.KEY_COLUMN_USAGE k ON k.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = c.CONSTRAINT_NAME
        AND k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME
      LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = c.CONSTRAINT_NAME
        AND r.TABLE_NAME = c.TABLE_NAME
    WHERE c.TABLE_SCHEMA = ${quoteValue(schema)} AND c.TABLE_NAME = ${quoteValue(name)}
    ORDER BY FIELD(c.CONSTRAINT_TYPE, 'PRIMARY KEY', 'UNIQUE', 'CHECK', 'FOREIGN KEY'), c.CONSTRAINT_NAME, k.ORDINAL_POSITION LIMIT 2000`);
  // MySQL before 8.0.16 has no CHECK constraints.
  const checkRows = await client.run(`SELECT CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ${quoteValue(schema)}`).catch((): Value[][] => []);
  const checks = new Map(checkRows.map(([constraint, clause]) => [constraint, clause]));
  const constraints: Constraint[] = [];
  const rulesOf = new Map<Constraint, string>();
  for (const [constraint, type, column, otherSchema, other, referenced, update, remove] of parts) {
    let one = constraints.find((each) => each.name === constraint);
    if (!one) {
      const letter = type === "PRIMARY KEY" ? "p" : type === "UNIQUE" ? "u" : type === "FOREIGN KEY" ? "f" : "c";
      one = { name: constraint!, kind: letter, definition: "", table: other ? { schema: otherSchema!, name: other } : null, cascades: remove === "CASCADE", columns: [], references: [] };
      constraints.push(one);
      rulesOf.set(one, rules(update, remove));
    }
    if (column) one.columns.push(column);
    if (referenced) one.references.push(referenced);
  }
  for (const one of constraints) {
    const named = list(one.columns);
    if (one.kind === "p") one.definition = `PRIMARY KEY (${named})`;
    else if (one.kind === "u") one.definition = `UNIQUE (${named})`;
    else if (one.kind === "f") one.definition = `FOREIGN KEY (${named}) REFERENCES ${tableName(dialects.mysql, one.table!.schema, one.table!.name)} (${list(one.references)})${rulesOf.get(one)}`;
    else one.definition = `CHECK (${checks.get(one.name) ?? "…"})`;
  }

  const incomingParts = await client.run(`
    SELECT k.CONSTRAINT_NAME, k.TABLE_SCHEMA, k.TABLE_NAME, k.COLUMN_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE
    FROM information_schema.KEY_COLUMN_USAGE k
      JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        AND r.TABLE_NAME = k.TABLE_NAME
    WHERE k.REFERENCED_TABLE_SCHEMA = ${quoteValue(schema)} AND k.REFERENCED_TABLE_NAME = ${quoteValue(name)}
    ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION LIMIT 2000`);
  const incoming: Constraint[] = [];
  for (const [constraint, otherSchema, other, column, referenced, update, remove] of incomingParts) {
    let one = incoming.find((each) => each.name === constraint && each.table?.schema === otherSchema && each.table?.name === other);
    if (!one) {
      one = { name: constraint!, kind: "f", definition: "", table: { schema: otherSchema!, name: other! }, cascades: remove === "CASCADE", columns: [], references: [] };
      incoming.push(one);
      one.definition = rules(update, remove);
    }
    one.columns.push(column!);
    one.references.push(referenced!);
  }
  for (const one of incoming) one.definition = `FOREIGN KEY (${list(one.columns)}) REFERENCES ${table} (${list(one.references)})${one.definition}`;

  // SHOW INDEX has the same first columns in MySQL and MariaDB; MySQL 8 adds the expression of a functional index at 14.
  const indexes: Structure["indexes"] = [];
  if (kind === "r") {
    const byName = new Map<string, { unique: boolean; type: string; parts: string[] }>();
    for (const row of await client.run(`SHOW INDEX FROM ${table}`)) {
      const [, nonUnique, index, , column, , , subPart, , , type] = row;
      const entry = byName.get(index!) ?? { unique: nonUnique === "0", type: type ?? "", parts: [] };
      byName.set(index!, entry);
      entry.parts.push(column ? `${quoteName(column)}${subPart ? `(${subPart})` : ""}` : `(${row[14] ?? "…"})`);
    }
    for (const [index, { unique, type, parts: named }] of byName) {
      indexes.push({
        name: index,
        definition: `CREATE ${unique ? "UNIQUE " : ""}INDEX ${quoteName(index)} ON ${table} (${named.join(", ")})${type && type !== "BTREE" ? ` USING ${type}` : ""}`,
        ofConstraint: index === "PRIMARY" || constraints.some((one) => one.name === index && one.kind === "u"),
      });
    }
  }

  const triggers = (
    await client.run(`
      SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT FROM information_schema.TRIGGERS
      WHERE EVENT_OBJECT_SCHEMA = ${quoteValue(schema)} AND EVENT_OBJECT_TABLE = ${quoteValue(name)} ORDER BY ACTION_ORDER, TRIGGER_NAME`)
  ).map(([trigger, timing, event, statement]) => ({ name: trigger!, definition: `CREATE TRIGGER ${quoteName(trigger!)} ${timing} ${event} ON ${table} FOR EACH ROW ${statement}` }));

  // The server writes CREATE itself, without the schema in front.
  const [created] = await client.run(`SHOW CREATE ${kind === "r" ? "TABLE" : "VIEW"} ${table}`);
  const create = [`${created?.[1] ?? ""};`, ...triggers.map((one) => `${one.definition};`)].join("\n\n");

  return {
    oid: idOf(schema, name),
    schema,
    name,
    kind,
    // A view's comment is always "VIEW".
    comment: kind === "r" ? found[1] || null : null,
    definition: null,
    columns,
    constraints,
    incoming,
    indexes,
    triggers,
    create: `${create}\n`,
  };
}
