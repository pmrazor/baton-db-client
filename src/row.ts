// The tab that shows one row of a result with its whole values.

import { JSONS } from "./cells.ts";
import { t } from "./i18n.ts";
import type { Field, Value } from "./driver.ts";

/** What is shown, by the key of the tab with the result. The rows are its own list, which may be emptied. */
const shown = new Map<string, { fields: Field[]; rows: Value[][]; index: number; column: number }>();

export async function showRow(key: string, fields: Field[], rows: Value[][], index: number): Promise<void> {
  if (!rows[index]) return;
  const old = shown.get(key);
  shown.set(key, { fields, rows, index, column: old?.fields === fields ? old.column : 0 });
  await baton.views.open({ view: "row", key, title: t("Row", "행"), params: null });
  await baton.views.refresh("row", key);
}

export async function forgetRow(key: string): Promise<void> {
  if (shown.delete(key)) await baton.views.refresh("row", key);
}

baton.commands.on("pickColumn", async ({ tab: key, column }) => {
  const row = shown.get(key);
  if (row) row.column = column;
  await baton.views.refresh("row", key);
});

baton.commands.on("stepRow", async ({ tab: key, by }) => {
  const row = shown.get(key);
  if (row?.rows[row.index + by]) row.index += by;
  await baton.views.refresh("row", key);
});

function pretty(value: string, type: number): string {
  if (!JSONS.includes(type) || value.length > 200_000) return value;
  try {
    const parsed = JSON.parse(value);
    // Not if that would change a big number.
    return JSON.stringify(parsed) === value.replace(/("(?:[^"\\]|\\.)*")|\s+/g, "$1") ? JSON.stringify(parsed, null, 2) : value;
  } catch {
    return value;
  }
}

baton.views.provide("row", ({ key }) => {
  const row = shown.get(key);
  const values = row?.rows[row.index];
  if (!row || !values) {
    return { title: t("Row", "행"), body: { type: "message", text: t("Double-click a row of a result.", "결과의 행을 더블클릭하면 여기에 보여요.") } };
  }
  const { fields, index, column } = row;
  const value = values[column];
  return {
    title: t(`Row ${index + 1}`, `${index + 1}번째 행`),
    toolbar: [
      { icon: "chevron-up", label: t("Previous row", "이전 행"), command: "stepRow", args: { tab: key, by: -1 }, disabled: index === 0 },
      { icon: "chevron-down", label: t("Next row", "다음 행"), command: "stepRow", args: { tab: key, by: 1 }, disabled: index + 1 >= row.rows.length },
    ],
    body: {
      type: "split",
      direction: "right",
      size: 0.45,
      first: {
        type: "list",
        rows: fields.map((field, i) => ({
          id: String(i),
          title: field.name,
          subtitle: values[i] === null ? "NULL" : values[i]!.slice(0, 200),
          tone: i === column ? "accent" : "normal",
          command: { command: "pickColumn", args: { tab: key, column: i } },
        })),
      },
      second:
        value === null || value === undefined
          ? { type: "message", text: "NULL" }
          : { type: "code", text: pretty(value, fields[column].type), language: JSONS.includes(fields[column].type) ? "json" : undefined, wrap: true },
    },
  };
});
