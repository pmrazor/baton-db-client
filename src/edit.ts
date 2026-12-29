// Makes the SQL that filters and changes rows. No views and no connection here.

import { quoteName } from "./sql.ts";

/** What has to be known of a column to change it. */
export interface EditColumn {
  name: string;
  type: string;
  notNull: boolean;
  /** Its values are texts, so an empty one is not the same as none. */
  text: boolean;
  /** Only the server gives its values. */
  fixed: boolean;
}

export type Value = string | null;

/** Read the same by the server whatever `standard_conforming_strings` is. */
export function quoteValue(value: Value): string {
  if (value === null) return "NULL";
  const quoted = `'${value.replaceAll("'", "''")}'`;
  return value.includes("\\") ? `E${quoted.replaceAll("\\", "\\\\")}` : quoted;
}

export const tableName = (schema: string, name: string): string => `${quoteName(schema)}.${quoteName(name)}`;

export const OPERATORS = ["contains", "=", "<>", ">", ">=", "<", "<=", "is null", "is not null"] as const;
export type Operator = (typeof OPERATORS)[number];

export function condition(column: string, operator: Operator, value: string): string {
  const name = quoteName(column);
  if (operator === "is null" || operator === "is not null") return `${name} ${operator.toUpperCase()}`;
  // `\` is what escapes in LIKE.
  if (operator === "contains") return `${name}::text ILIKE ${quoteValue(`%${value.replace(/[\\%_]/g, "\\$&")}%`)}`;
  return `${name} ${operator} ${quoteValue(value)}`;
}

/** Finds the one row again. */
export const keyCondition = (key: [string, Value][]): string => key.map(([name, value]) => `${quoteName(name)} = ${quoteValue(value)}`).join(" AND ");

/** An editor may change the line ends of a text that nobody touched. */
const sameLines = (text: string): string => text.replace(/\r\n?/g, "\n");

/** What was typed for a column. `isNull`: its NULL box, `undefined` if it has none. */
export function typedValue(column: EditColumn, before: Value, typed: string, isNull: boolean | undefined): Value {
  // Typing into a value that was NULL is enough to give it one.
  if (isNull && (before !== null || typed === "")) return null;
  if (before !== null && sameLines(typed) === sameLines(before)) return before;
  if (typed === "" && !column.text && !column.notNull) return null;
  return typed;
}

export interface Change {
  column: string;
  before: Value;
  after: Value;
}

/** Also checks that the values that are replaced are still those that the user saw. */
export function updateSql(table: string, changes: Change[], key: [string, Value][]): string {
  const sets = changes.map(({ column, after }) => `${quoteName(column)} = ${quoteValue(after)}`);
  // `format` gives a value the way it was sent to us; a cast to text differs for some types.
  const same = changes.map(({ column, before }) => (before === null ? `${quoteName(column)} IS NULL` : `format('%s', ${quoteName(column)}) = ${quoteValue(before)}`));
  return `UPDATE ${table}\nSET ${sets.join(",\n    ")}\nWHERE ${[keyCondition(key), ...same].join("\n  AND ")}`;
}

export function insertSql(table: string, values: [string, Value][]): string {
  if (!values.length) return `INSERT INTO ${table} DEFAULT VALUES`;
  return `INSERT INTO ${table} (${values.map(([name]) => quoteName(name)).join(", ")})\nVALUES (${values.map(([, value]) => quoteValue(value)).join(", ")})`;
}

export const deleteSql = (table: string, key: [string, Value][]): string => `DELETE FROM ${table}\nWHERE ${keyCondition(key)}`;
