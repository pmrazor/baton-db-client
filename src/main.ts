// Each file registers its views and commands when it is loaded.
import "./tree.ts";
import { closeExport } from "./export.ts";
import { closeForm } from "./form.ts";
import { closeQuery } from "./query.ts";
import { closeTable } from "./table.ts";

baton.views.onClose(({ view, key }) => {
  const closers: Record<string, (key: string) => Promise<void>> = { query: closeQuery, connection: closeForm, table: closeTable, export: closeExport };
  closers[view]?.(key).catch((error) => console.warn(error));
});
