// The tab that exports rows: text to copy, or a file where the user wants it.

import { type Format, FORMATS, fileName, languageOf, MAX_PREVIEW, utf8Length, type Writer, writerFor } from "./formats.ts";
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
  /**
   * Gives all rows a part at a time, from the first, until `take` gives `false`. May be called again. `cut`: some values of these rows
   * aren't whole.
   */
  read(take: (fields: Field[], rows: Value[][], cut: boolean) => Promise<boolean>): Promise<void>;
  stop(): Promise<void>;
  /** After each export. */
  done(): Promise<void>;
}

interface Export {
  source: Source;
  format: Format;
  header: boolean;
  bom: boolean;
  /** What is shown: all of it, or its start. */
  text: string | null;
  rows: number;
  /** The text has all rows. */
  whole: boolean;
  running: "text" | "file" | null;
  /** What a file that is being written has so far. */
  written: { rows: number; bytes: number };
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
    text: null, rows: 0, whole: true, running: null, written: { rows: 0, bytes: 0 }, stopping: false, error: null, saved: null,
  };
  if (old?.running) await stop(old).catch(() => {});
  exports_.set(key, one);
  await baton.views.open({ view: "export", key, title: t(`Export ${source.name}`, `${source.name} 내보내기`), params: null });
  await make(key, one);
}

export async function closeExport(key: string): Promise<void> {
  const one = exports_.get(key);
  exports_.delete(key);
  if (one?.running) await stop(one);
}

async function stop(one: Export): Promise<void> {
  one.stopping = true;
  await one.source.stop();
}

/** Writes the rows a part at a time, until `put` gives `false`, and then the end, which always has to be taken. */
async function produce(one: Export, put: (texts: string[], rows: number) => Promise<boolean>): Promise<void> {
  let writer: Writer | null = null;
  await one.source.read(async (fields, rows, cut) => {
    // The source may have been between two parts when it was told to stop.
    if (one.stopping) throw new Error(t("Stopped.", "멈췄어요."));
    if (cut) throw new Error(t("Some values are over 256 KB, so they can't be exported whole here. Leave those columns out in a query.", "256 KB가 넘는 값이 있어서 그대로 내보낼 수 없어요. 쿼리에서 그 컬럼을 빼고 내보내 주세요."));
    const first = writer === null;
    writer ??= writerFor(one.format, fields, one.header, one.source.table, one.source.dialect);
    const texts = rows.map((one) => writer!.row(one));
    if (first) texts.unshift(writer.start);
    return put(texts, rows.length);
  });
  if (writer) await put([(writer as Writer).end()], 0);
}

async function make(key: string, one: Export): Promise<void> {
  if (one.running) return;
  Object.assign(one, { running: "text", stopping: false, error: null, saved: null, text: null, rows: 0, whole: true });
  await refresh(key);
  const parts: string[] = [];
  let bytes = 0;
  let rows = 0;
  try {
    await produce(one, async (texts, count) => {
      // The first part has what comes before the rows too.
      const extra = texts.length - count;
      for (const [i, text] of texts.entries()) {
        const size = utf8Length(text);
        if (count && i >= extra && bytes + size > MAX_PREVIEW) {
          one.whole = false;
          return false;
        }
        parts.push(text);
        bytes += size;
        if (count && i >= extra) rows += 1;
      }
      return true;
    });
    Object.assign(one, { text: parts.join(""), rows });
  } catch (error) {
    one.error = one.stopping ? t("Stopped.", "멈췄어요.") : errorText(error);
  } finally {
    one.running = null;
    await one.source.done().catch(() => {});
    if (exports_.get(key) === one) await refresh(key);
  }
}

const delimited = (one: Export): boolean => one.format === "csv" || one.format === "tsv";

/** Fills the file that the user chose. Without its end, nothing is left of it. */
async function write(key: string, one: Export, file: SaveFile): Promise<void> {
  const { written } = one;
  let shownAt = Date.now();
  try {
    if (one.bom && delimited(one)) await file.write("\uFEFF");
    if (one.whole && one.text !== null) {
      await file.write(one.text);
      written.rows = one.rows;
    } else {
      await produce(one, async (texts, rows) => {
        const text = texts.join("");
        await file.write(text);
        written.rows += rows;
        written.bytes += utf8Length(text);
        if (Date.now() - shownAt > 1_000) {
          shownAt = Date.now();
          refresh(key).catch(() => {});
        }
        return true;
      });
    }
    await file.close();
    one.saved = file.name;
    await baton.ui.toast(t(`Saved ${written.rows} rows to ${file.name}.`, `${file.name}에 ${written.rows}행을 저장했어요.`), { tone: "ok" });
  } catch (error) {
    await file.abort().catch(() => {});
    one.error = one.stopping ? t("Stopped. No file was saved.", "멈췄어요. 파일은 저장하지 않았어요.") : errorText(error);
  } finally {
    one.running = null;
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

function progress(one: Export): string {
  if (one.stopping) return t("Stopping…", "멈추는 중…");
  if (one.running === "text") return t("Exporting…", "내보내는 중…");
  const { rows, bytes } = one.written;
  return t(`Saving… ${rows} rows · ${size(bytes)}`, `저장하는 중… ${rows}행 · ${size(bytes)}`);
}

baton.views.provide("export", ({ key }) => {
  const one = exports_.get(key);
  if (!one) return { title: t("Export", "내보내기"), body: { type: "message", text: t("Export again from a table or a query.", "테이블이나 쿼리에서 다시 내보내 주세요.") } };
  const args = { tab: key };
  const { format, text, source } = one;
  const parts: string[] = [];
  if (text !== null) {
    if (one.whole) parts.push(t(`${one.rows} rows · ${size(utf8Length(text))}`, `${one.rows}행 · ${size(utf8Length(text))}`));
    else parts.push(t(`shows the first ${one.rows} rows; a file gets all of them`, `처음 ${one.rows}행만 보여요. 파일로 저장하면 모두 들어가요`));
    if (source.note) parts.push(source.note);
    if (one.saved) parts.push(t(`saved to ${one.saved}`, `${one.saved}에 저장했어요`));
  }
  const failed = one.error !== null && text !== null;
  return {
    title: t(`Export ${source.name}`, `${source.name} 내보내기`),
    toolbar: [
      one.running
        ? { icon: "square", label: t("Stop", "멈추기"), command: "stopExport", args, disabled: one.stopping }
        : { icon: "refresh-cw", label: t("Export again", "다시 내보내기"), command: "makeExport", args },
    ],
    banner: failed ? { text: one.error!, tone: "danger" } : { text: parts.join(" · ") || t("Copy the text, or save it as a file.", "텍스트를 복사하거나 파일로 저장해요.") },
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
              { type: "check", id: "header", label: t("Column names in the first line", "첫 줄에 컬럼 이름"), value: one.header, disabled: !delimited(one), change: { command: "makeExport", args } },
              { type: "check", id: "bom", label: t("For Excel (BOM)", "엑셀용 (BOM)"), value: one.bom, disabled: !delimited(one) },
            ],
          },
        ],
        buttons: [{ label: t("Save as a file…", "파일로 저장…"), command: "saveExport", args, primary: true, disabled: text === null || one.running !== null }],
      },
      second: one.running
        ? { type: "loading", text: progress(one) }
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
  if (one.running) return;
  choose(one, values);
  await make(key, one);
});

baton.commands.on("stopExport", async ({ tab: key }) => {
  const one = exportOf(key);
  if (!one.running) return;
  one.stopping = true;
  await refresh(key);
  await stop(one);
});

baton.commands.on("saveExport", async ({ tab: key }, { values }) => {
  const one = exportOf(key);
  if (one.text === null || one.running) return;
  if (typeof values.bom === "boolean") one.bom = values.bom;
  // Before asking, so that a second click doesn't ask twice.
  Object.assign(one, { running: "file", written: { rows: 0, bytes: 0 }, stopping: false, error: null, saved: null });
  const file = await baton.files.saveAs({ name: fileName(one.source.name, one.format, new Date()) }).catch((error) => {
    one.running = null;
    throw error;
  });
  if (!file) {
    one.running = null;
    return;
  }
  await refresh(key);
  // Not awaited: a command may take 10 minutes, and a big table longer.
  write(key, one, file).catch((error) => console.error(error));
});
