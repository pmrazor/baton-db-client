// The tab that exports rows: text to copy, or a file in the folder.

import { type Format, FORMATS, fileName, languageOf, MAX_BYTES, utf8Length, type Writer, writerFor } from "./formats.ts";
import { t } from "./i18n.ts";
import type { Dialect } from "./dialect.ts";
import type { Field, Value } from "./driver.ts";
import { errorText } from "./tree.ts";

const formatName: Record<Format, string> = {
  csv: "CSV",
  tsv: t("TSV (for spreadsheets)", "TSV (스프레드시트에 붙여넣기)"),
  json: "JSON",
  sql: "SQL INSERT",
  markdown: "Markdown",
};
/** Where the rows come from. */
export interface Source {
  /** For the title and the name of the file. */
  name: string;
  /** The table that INSERT statements go into, as SQL. */
  table: string;
  dialect: Dialect;
  /** Said with what was exported, such as that only the loaded rows are there. */
  note: string | null;
  /** Gives the rows a part at a time, until `take` returns `false`. `cut`: some values of these rows aren't whole. */
  read(take: (fields: Field[], rows: Value[][], cut: boolean) => boolean): Promise<void>;
  stop(): Promise<void>;
  /** After each export. */
  done(): Promise<void>;
}

interface Export {
  source: Source;
  format: Format;
  header: boolean;
  bom: boolean;
  text: string | null;
  rows: number;
  /** All rows fit. */
  whole: boolean;
  running: boolean;
  stopping: boolean;
  error: string | null;
  saved: string | null;
}

const exports_ = new Map<string, Export>();

const refresh = (key: string): Promise<void> => baton.views.refresh("export", key);

/** Opens the tab and makes the text. `key` is the source's own. */
export async function openExport(key: string, source: Source): Promise<void> {
  const old = exports_.get(key);
  const one: Export = {
    source, format: old?.format ?? "csv", header: old?.header ?? true, bom: old?.bom ?? false,
    text: null, rows: 0, whole: true, running: false, stopping: false, error: null, saved: null,
  };
  if (old?.running) await old.source.stop().catch(() => {});
  exports_.set(key, one);
  await baton.views.open({ view: "export", key, title: t(`Export ${source.name}`, `${source.name} 내보내기`), params: null });
  await make(key, one);
}

export async function closeExport(key: string): Promise<void> {
  const one = exports_.get(key);
  exports_.delete(key);
  if (one?.running) await one.source.stop();
}

async function make(key: string, one: Export): Promise<void> {
  if (one.running) return;
  Object.assign(one, { running: true, stopping: false, error: null, saved: null, text: null, rows: 0, whole: true });
  await refresh(key);
  const parts: string[] = [];
  let writer: Writer | null = null;
  let bytes = 0;
  let rows = 0;
  let cut = false;
  try {
    await one.source.read((fields, page, shortened) => {
      cut ||= shortened;
      if (cut) return false;
      writer ??= writerFor(one.format, fields, one.header, one.source.table, one.source.dialect);
      if (!rows) {
        parts.push(writer.start);
        bytes += utf8Length(writer.start);
      }
      // The end of an INSERT has to fit too.
      for (const values of page) {
        const text = writer.row(values);
        const size = utf8Length(text);
        if (bytes + size + 3 > MAX_BYTES) {
          one.whole = false;
          return false;
        }
        parts.push(text);
        bytes += size;
        rows += 1;
      }
      return true;
    });
    if (cut) throw new Error(t("Some values are over 256 KB, so they can't be exported whole here. Leave those columns out in a query.", "256 KB가 넘는 값이 있어서 그대로 내보낼 수 없어요. 쿼리에서 그 컬럼을 빼고 내보내 주세요."));
    if (writer) parts.push((writer as Writer).end());
    Object.assign(one, { text: parts.join(""), rows });
  } catch (error) {
    one.error = one.stopping ? t("Stopped.", "멈췄어요.") : errorText(error);
  } finally {
    one.running = false;
    await one.source.done().catch(() => {});
    if (exports_.get(key) === one) await refresh(key);
  }
}

function exportOf(key: string): Export {
  const one = exports_.get(key);
  if (!one) throw new Error(t("Export it again from its table or query.", "테이블이나 쿼리에서 다시 내보내 주세요."));
  return one;
}

const size = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(2)} MB`);

baton.views.provide("export", ({ key }) => {
  const one = exports_.get(key);
  if (!one) return { title: t("Export", "내보내기"), body: { type: "message", text: t("Export again from a table or a query.", "테이블이나 쿼리에서 다시 내보내 주세요.") } };
  const args = { tab: key };
  const { format, text, source } = one;
  const delimitedFormat = format === "csv" || format === "tsv";
  const parts: string[] = [];
  if (text !== null) {
    parts.push(t(`${one.rows} rows · ${size(utf8Length(text))}`, `${one.rows}행 · ${size(utf8Length(text))}`));
    if (!one.whole) parts.push(t(`only the first ${one.rows} rows fit in 1 MB; filter the rows to export the rest`, `1 MB에 맞게 처음 ${one.rows}행만 넣었어요. 나머지는 필터로 나눠서 내보내 주세요`));
    if (source.note) parts.push(source.note);
    if (one.saved) parts.push(t(`saved to ${one.saved}`, `${one.saved}에 저장했어요`));
  }
  return {
    title: t(`Export ${source.name}`, `${source.name} 내보내기`),
    toolbar: [
      one.running
        ? { icon: "square", label: t("Stop", "멈추기"), command: "stopExport", args, disabled: one.stopping }
        : { icon: "refresh-cw", label: t("Export again", "다시 내보내기"), command: "makeExport", args },
    ],
    banner: { text: parts.join(" · ") || t("Copy the text, or save it as a file in db-exports.", "텍스트를 복사하거나 db-exports 폴더에 파일로 저장해요.") },
    body: {
      type: "split",
      size: 0.2,
      first: {
        type: "form",
        fields: [
          {
            type: "row",
            fields: [
              { type: "select", id: "format", label: t("Format", "형식"), value: format, options: FORMATS.map((value) => ({ value, label: formatName[value] })), change: { command: "makeExport", args } },
              { type: "check", id: "header", label: t("Column names in the first line", "첫 줄에 컬럼 이름"), value: one.header, disabled: !delimitedFormat, change: { command: "makeExport", args } },
              { type: "check", id: "bom", label: t("For Excel (BOM)", "엑셀용 (BOM)"), value: one.bom, disabled: !delimitedFormat },
            ],
          },
        ],
        buttons: [
          {
            label: baton.workspace.name === null ? t("Save as a file (open a folder first)", "파일로 저장 (폴더를 먼저 열어 주세요)") : t("Save as a file", "파일로 저장"),
            command: "saveExport",
            args,
            primary: true,
            disabled: text === null || one.running || baton.workspace.name === null,
          },
        ],
      },
      second: one.running
        ? { type: "loading", text: one.stopping ? t("Stopping…", "멈추는 중…") : t("Exporting…", "내보내는 중…") }
        : text === null
          ? { type: "message", text: one.error ?? "", tone: "danger" }
          : { type: "code", text, language: languageOf[format] },
    },
  };
});

/** The choices of the form; a command of the toolbar has none. */
function choose(one: Export, values: Record<string, unknown>): void {
  if (FORMATS.includes(values.format as Format)) one.format = values.format as Format;
  if (typeof values.header === "boolean") one.header = values.header;
  if (typeof values.bom === "boolean") one.bom = values.bom;
}

baton.commands.on("makeExport", async ({ tab: key }, { values }) => {
  const one = exportOf(key);
  choose(one, values);
  await make(key, one);
});

baton.commands.on("stopExport", async ({ tab: key }) => {
  const one = exportOf(key);
  if (!one.running) return;
  one.stopping = true;
  await refresh(key);
  await one.source.stop();
});

baton.commands.on("saveExport", async ({ tab: key }, { values }) => {
  const one = exportOf(key);
  choose(one, values);
  if (one.text === null || one.running) return;
  if (baton.workspace.name === null) throw new Error(t("Open a folder first.", "폴더를 먼저 열어 주세요."));
  const path = fileName(one.source.name, one.format, new Date());
  const bom = one.bom && (one.format === "csv" || one.format === "tsv");
  await baton.files.write(path, bom ? `\uFEFF${one.text}` : one.text);
  one.saved = path;
  await refresh(key);
  await baton.editor.open(path).catch(() => baton.ui.toast(t(`Saved to ${path}.`, `${path}에 저장했어요.`), { tone: "ok" }));
});
