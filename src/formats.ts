// Rows as text: CSV, TSV, JSON, INSERT statements or a Markdown table. No views here.

import { BOOL, JSONS, NUMBERS } from "./cells.ts";
import type { Dialect } from "./dialect.ts";
import type { Field, Value } from "./driver.ts";

export const FORMATS = ["csv", "tsv", "json", "sql", "markdown"] as const;
export type Format = (typeof FORMATS)[number];

export const extensionOf: Record<Format, string> = { csv: "csv", tsv: "tsv", json: "json", sql: "sql", markdown: "md" };
export const languageOf: Record<Format, string | undefined> = { csv: undefined, tsv: undefined, json: "json", sql: "sql", markdown: "markdown" };

/** A view shows a text of up to 1,000,000 characters; a file has no such limit. Leaves room for the end. */
export const MAX_PREVIEW = 999_000;
/** `bytea`, and MySQL's bytes, which are shown as `0x…`. */
const BYTES = 17;
/** Rows in one INSERT. */
const PER_INSERT = 100;

export interface Writer {
  start: string;
  row(values: Value[]): string;
  end(): string;
}

/** A number as it is, if JSON and SQL read it as the same number. `NaN` and `Infinity` aren't. */
const plainNumber = (value: string, type: number): boolean => NUMBERS.includes(type) && /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(value);

/** Like PostgreSQL's CSV: a NULL is empty, an empty text is `""`. */
function delimited(fields: Field[], header: boolean, separator: string): Writer {
  const cell = (value: Value): string => {
    if (value === null) return "";
    const quote = value === "" || value.includes(separator) || /["\r\n]/.test(value) || value !== value.trim();
    return quote ? `"${value.replaceAll('"', '""')}"` : value;
  };
  const line = (values: Value[]): string => `${values.map(cell).join(separator)}\n`;
  return { start: header ? line(fields.map((one) => one.name)) : "", row: line, end: () => "" };
}

function json(fields: Field[]): Writer {
  // An object can't have a name twice.
  const used = new Set<string>();
  const names = fields.map(({ name }) => {
    let unique = name;
    for (let i = 2; used.has(unique); i++) unique = `${name}_${i}`;
    used.add(unique);
    return JSON.stringify(unique);
  });
  const value = (value: Value, { type }: Field): string => {
    if (value === null) return "null";
    if (type === BOOL) return value === "t" ? "true" : "false";
    // The server only gives valid JSON, and numbers in it may be too big for JavaScript.
    if (JSONS.includes(type) || plainNumber(value, type)) return value;
    return JSON.stringify(value);
  };
  let count = 0;
  return {
    start: "[",
    row: (values) => `${count++ ? "," : ""}\n  {${values.map((one, i) => `${names[i]}: ${value(one, fields[i])}`).join(", ")}}`,
    end: () => (count ? "\n]\n" : "]\n"),
  };
}

function inserts(fields: Field[], table: string, dialect: Dialect): Writer {
  const columns = fields.map((one) => dialect.quoteName(one.name)).join(", ");
  const value = (value: Value, { type }: Field): string => {
    if (value === null) return "NULL";
    if (type === BOOL) return value === "t" ? "TRUE" : "FALSE";
    return plainNumber(value, type) ? value : dialect.quoteValue(value, type === BYTES);
  };
  let count = 0;
  return {
    start: "",
    row(values) {
      const tuple = `(${values.map((one, i) => value(one, fields[i])).join(", ")})`;
      const first = count++ % PER_INSERT === 0;
      return first ? `${count > 1 ? ";\n" : ""}INSERT INTO ${table} (${columns}) VALUES\n  ${tuple}` : `,\n  ${tuple}`;
    },
    end: () => (count ? ";\n" : ""),
  };
}

function markdown(fields: Field[]): Writer {
  const cell = (value: Value): string => (value === null ? "" : value.replace(/[\\|]/g, "\\$&").replace(/\r?\n|\r/g, "<br>"));
  const line = (values: Value[]): string => `| ${values.map(cell).join(" | ")} |\n`;
  const rule = `|${fields.map((one) => (NUMBERS.includes(one.type) ? " ---: " : " --- ")).join("|")}|\n`;
  return { start: line(fields.map((one) => one.name)) + rule, row: line, end: () => "" };
}

export function writerFor(format: Format, fields: Field[], header: boolean, table: string, dialect: Dialect): Writer {
  switch (format) {
    case "csv":
      return delimited(fields, header, ",");
    case "tsv":
      return delimited(fields, header, "\t");
    case "json":
      return json(fields);
    case "sql":
      return inserts(fields, table, dialect);
    case "markdown":
      return markdown(fields);
  }
}

/** The bytes of a text in UTF-8, without making them. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // A pair of surrogates is 4 bytes together.
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code < 0xdc00 ? 4 : code >= 0xdc00 && code < 0xe000 ? 0 : 3;
  }
  return bytes;
}

/** A name of a file that works on all systems. */
export function fileName(name: string, format: Format, now: Date): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  const safe = [...name.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").trim()].slice(0, 60).join("").replace(/^\.+/, "_") || "export";
  return `${safe}-${stamp}.${extensionOf[format]}`;
}
