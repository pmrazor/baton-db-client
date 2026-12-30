// Makes the SQL that filters and changes rows. No views and no connection here.

import type { Dialect } from "./dialect.ts";
import type { Value } from "./driver.ts";

/** What has to be known of a column to change it. */
export interface EditColumn {
  name: string;
  type: string;
  notNull: boolean;
  /** Its values are texts, so an empty one is not the same as none. */
  text: boolean;
  /** Only the server gives its values. */
  fixed: boolean;
  /** MySQL bytes, shown as `0x…`; they can't be typed. */
  binary?: boolean;
}

/** A column of a key and its value. */
export type KeyPart = [name: string, value: Value, binary?: boolean];

export const OPERATORS = ["contains", "=", "<>", ">", ">=", "<", "<=", "is null", "is not null"] as const;
export type Operator = (typeof OPERATORS)[number];

export function condition(dialect: Dialect, column: string, operator: Operator, value: string): string {
  const name = dialect.quoteName(column);
  if (operator === "is null" || operator === "is not null") return `${name} ${operator.toUpperCase()}`;
  if (operator === "contains") return dialect.contains(name, value);
  return `${name} ${operator} ${dialect.quoteValue(value)}`;
}

/** Finds the one row again. */
export const keyCondition = (dialect: Dialect, key: KeyPart[]): string =>
  key.map(([name, value, binary]) => `${dialect.quoteName(name)} = ${dialect.quoteValue(value, binary)}`).join(" AND ");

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
export function updateSql(dialect: Dialect, table: string, changes: Change[], key: KeyPart[]): string {
  const name = dialect.quoteName;
  const sets = changes.map(({ column, after }) => `${name(column)} = ${dialect.quoteValue(after)}`);
  const same = changes.map(({ column, before }) => (before === null ? `${name(column)} IS NULL` : dialect.same(name(column), before)));
  return `UPDATE ${table}\nSET ${sets.join(",\n    ")}\nWHERE ${[keyCondition(dialect, key), ...same].join("\n  AND ")}`;
}

export function insertSql(dialect: Dialect, table: string, values: [string, Value][]): string {
  if (!values.length) return dialect.insertDefaults(table);
  return `INSERT INTO ${table} (${values.map(([name]) => dialect.quoteName(name)).join(", ")})\nVALUES (${values.map(([, value]) => dialect.quoteValue(value)).join(", ")})`;
}

export const deleteSql = (dialect: Dialect, table: string, key: KeyPart[]): string => `DELETE FROM ${table}\nWHERE ${keyCondition(dialect, key)}`;
