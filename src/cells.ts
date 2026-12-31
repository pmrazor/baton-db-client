// Rows of the database as a table of a view.

import type { Field, Value } from "./driver.ts";

export const NUMBERS = [20, 21, 23, 26, 700, 701, 1700];
export const BOOL = 16;
export const JSONS = [114, 3802];

/** A view can have 100 columns, and be 8 MB of JSON where a character takes up to 6 bytes. */
export const MAX_COLUMNS = 100;
const MAX_VIEW_CHARS = 1_200_000;

/** Numbers as numbers, so that Baton sorts them by value, unless that would change what is shown. */
function toCell(value: Value, type: number, limit: number): Cell {
  if (value === null) return null;
  if (type === BOOL) return value === "t";
  if (NUMBERS.includes(type)) {
    const number = Number(value);
    if (String(number) === value) return number;
  }
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** `columns`: more about each column, such as whether it can be edited. */
export function tableBody(fields: Field[], rows: Value[][], more: (row: number) => Partial<TableRow>, columns: (column: number) => Partial<Column> = () => ({})): TableBody {
  const shown = Math.min(fields.length, MAX_COLUMNS);
  // Shorter texts, until all of it fits in one message.
  let limit = 1_000;
  const size = (): number => {
    let chars = 0;
    for (const row of rows) for (let i = 0; i < shown; i++) chars += 4 + Math.min(row[i]?.length ?? 4, limit);
    return chars;
  };
  while (limit > 30 && size() > MAX_VIEW_CHARS) limit = Math.floor(limit / 2);
  return {
    type: "table",
    columns: fields.slice(0, shown).map((field, i) => ({ title: field.name, align: NUMBERS.includes(field.type) ? "right" : "left", ...columns(i) })),
    rows: rows.map((row, i) => ({ id: String(i), cells: row.slice(0, shown).map((value, column) => toCell(value, fields[column].type, limit)), ...more(i) })),
  };
}
