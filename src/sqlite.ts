// SQLite files over `baton.sqlite`: Baton runs the SQL, and this gives it the shape of a connection. It knows nothing of the views.

import { type Client, DbError, type Field, type Page, type Status, type Value } from "./driver.ts";
import { t } from "./i18n.ts";
import { onlyReads, splitSql, tagOf } from "./sql.ts";

/** The most that Baton allows for one statement. */
const TIMEOUT = 600_000;
/** Baton gives up to 20,000 rows or 4 MB at a time and forgets the rest, so more than one page is read ahead. */
const AHEAD = 5_000;
const MOST = 20_000;
const MAX_CELL = 256 * 1024;
/** When a page has this much, it ends early. */
const PAGE_BYTES = 3 * 1024 * 1024;

const BYTES = 17;

/** SQLite goes by the words in a type's name: https://www.sqlite.org/datatype3.html */
export function affinityOf(type: string): "integer" | "text" | "blob" | "real" | "numeric" {
  if (/int/i.test(type)) return "integer";
  if (/char|clob|text/i.test(type)) return "text";
  if (type === "" || /blob/i.test(type)) return "blob";
  return /real|floa|doub/i.test(type) ? "real" : "numeric";
}

/** Any value can be in any column, so what is there counts where the type leaves it open. */
function typeOf(column: SqliteColumn, values: SqliteValue[]): number {
  const affinity = affinityOf(column.type ?? "");
  if (affinity === "integer") return 20;
  if (affinity === "real") return 701;
  if (column.type && affinity === "blob") return BYTES;
  const some = values.filter((one) => one !== null);
  if (some.length && some.every((one) => one instanceof Uint8Array)) return BYTES;
  if (affinity !== "text" && some.length && some.every((one) => typeof one === "number" || typeof one === "bigint")) return 1700;
  return 25;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function toValue(value: SqliteValue, column: number, page: Page): Value {
  if (value === null) return null;
  if (typeof value === "string") {
    if (value.length <= MAX_CELL) return value;
    page.cut.add(column);
    // Not in the middle of a pair of surrogates.
    const end = /[\ud800-\udbff]/.test(value[MAX_CELL - 1]) ? MAX_CELL - 1 : MAX_CELL;
    return `${value.slice(0, end)}… (${t(`${value.length} characters in all`, `모두 ${value.length}자`)})`;
  }
  if (value instanceof Uint8Array) {
    page.blobs?.add(column);
    if (value.length * 2 + 2 <= MAX_CELL) return `0x${hex(value)}`;
    page.cut.add(column);
    return `0x${hex(value.subarray(0, MAX_CELL >> 1))}… (${t(`${value.length} bytes in all`, `모두 ${value.length}바이트`)})`;
  }
  // As SQLite writes them.
  if (value === Infinity) return "Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

const failed = (message: string, canceled = false): DbError => new DbError(message, { code: "", severity: "ERROR", authFailed: false, canceled });

/** `random()` would give other rows when a statement runs again for its next ones. */
const readsAgainAlike = (words: string[]): boolean => !words.some((word) => word === "RANDOM" || word === "RANDOMBLOB");

export class Lite implements Client {
  readonly kind = "sqlite";
  version = "";
  status: Status = "I";
  notices: string[] = [];
  fields: Field[] | null = null;
  tag: string | null = null;
  affected: number | null = null;

  private readonly db: SqliteDatabase;
  private running: AbortController | null = null;
  private sql = "";
  /** Rows that were read but not given yet. */
  private ahead: SqliteValue[][] = [];
  /** How many rows were read in all. */
  private read = 0;
  /** There are more rows than were read. */
  private rest = false;
  /** The rest can be read by running the statement again. */
  private again = false;
  /** Changes when someone else changes the file. */
  private dataVersion: SqliteValue = null;

  private constructor(db: SqliteDatabase) {
    this.db = db;
  }

  get closed(): boolean {
    return this.db.closed;
  }

  get product(): string {
    return `SQLite ${this.version}`;
  }

  /** `file`: the id of a file that the user picked. */
  static async connect(file: string, readOnly: boolean, signal?: AbortSignal): Promise<Lite> {
    const lite = new Lite(await baton.sqlite.open({ file, write: !readOnly }));
    try {
      signal?.throwIfAborted();
      // SQLite itself doesn't check foreign keys unless asked to.
      await lite.db.exec("PRAGMA foreign_keys = ON");
      // A file that isn't a database is only noticed when it is read.
      const { rows } = await lite.db.query("SELECT sqlite_version(), (SELECT count(*) FROM sqlite_master)");
      lite.version = String(rows[0][0]);
      return lite;
    } catch (error) {
      lite.close();
      throw error;
    }
  }

  private async ask(sql: string, limit: number): Promise<SqliteResult> {
    const running = new AbortController();
    this.running = running;
    try {
      return await this.db.query(sql, null, { limit, timeout: TIMEOUT, signal: running.signal });
    } catch (error) {
      if (this.status === "T") {
        const now = await this.readStatus();
        // As SQLite does when a change is stopped or the disk is full.
        if (now === "I") this.notices.push(t("The transaction was rolled back.", "트랜잭션이 롤백됐어요."));
      }
      const stopped = running.signal.aborted;
      throw failed(stopped ? t("The query was stopped.", "쿼리를 멈췄어요.") : error instanceof Error ? error.message : String(error), stopped);
    } finally {
      this.running = null;
    }
  }

  /** Nothing tells whether a transaction is open, but beginning one only works if none is. */
  private async readStatus(): Promise<Status> {
    try {
      await this.db.exec("BEGIN");
    } catch (error) {
      this.status = this.db.closed ? "I" : /within a transaction/i.test(String(error)) ? "T" : this.status;
      return this.status;
    }
    await this.db.exec("ROLLBACK");
    this.status = "I";
    return this.status;
  }

  private async readVersion(): Promise<SqliteValue> {
    return (await this.db.query("PRAGMA data_version")).rows[0]?.[0] ?? null;
  }

  async start(sql: string, rows: number): Promise<Page> {
    Object.assign(this, { notices: [], fields: null, tag: null, affected: null, sql, ahead: [], read: 0, rest: false, again: false });
    const [statement] = splitSql(sql, "sqlite");
    if (statement && onlyReads(statement)) {
      this.again = readsAgainAlike(statement.words);
      if (this.again) this.dataVersion = await this.readVersion();
    }
    const result = await this.ask(sql, Math.min(MOST, Math.max(rows, AHEAD)));
    if (["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"].includes(statement?.words[0] ?? "")) await this.readStatus();
    if (!result.columns.length) {
      this.affected = result.changes;
      this.tag = tagOf(sql, result.changes);
      return { rows: [], bytes: 0, more: false, cut: new Set(), blobs: new Set() };
    }
    if (statement && !onlyReads(statement)) this.affected = result.changes;
    this.fields = result.columns.map((column, i) => ({ name: column.name, type: typeOf(column, result.rows.map((row) => row[i])) }));
    this.keep(result);
    return this.page(rows);
  }

  private keep(result: SqliteResult): void {
    this.ahead = result.rows;
    this.read += result.rows.length;
    this.rest = result.more;
  }

  private page(rows: number): Page {
    const page: Page = { rows: [], bytes: 0, more: false, cut: new Set(), blobs: new Set() };
    let taken = 0;
    while (taken < this.ahead.length && page.rows.length < rows && page.bytes < PAGE_BYTES) {
      const row = this.ahead[taken++].map((value, i) => toValue(value, i, page));
      page.rows.push(row);
      for (const value of row) page.bytes += 16 + (value?.length ?? 0);
    }
    this.ahead = this.ahead.slice(taken);
    page.more = this.ahead.length > 0 || this.rest;
    if (!page.more) this.tag = `${tagOf(this.sql, null).split(" ")[0]} ${this.affected || this.read}`;
    return page;
  }

  async fetch(rows: number): Promise<Page> {
    if (!this.ahead.length && this.rest) {
      if (!this.again) throw failed(t("The rest of this result can't be read. Add LIMIT and OFFSET to see other rows.", "이 결과는 이어서 읽을 수 없어요. LIMIT과 OFFSET을 붙여서 나머지를 조회해 주세요."));
      // On lines of its own, so that a comment at its end ends. No limit in SQL: with one, Baton couldn't tell that there are more.
      const result = await this.ask(`SELECT * FROM (\n${this.sql}\n) LIMIT -1 OFFSET ${this.read}`, MOST);
      // Rows could be missing or come twice.
      if ((await this.readVersion()) !== this.dataVersion) throw failed(t("The file was changed meanwhile. Run it again to see the rest.", "그 사이에 파일이 바뀌었어요. 나머지를 보려면 다시 실행해 주세요."));
      this.keep(result);
    }
    return this.page(rows);
  }

  async finish(): Promise<void> {
    this.ahead = [];
    this.rest = false;
  }

  async run(sql: string): Promise<Value[][]> {
    const all: Value[][] = [];
    let page = await this.start(sql, MOST);
    all.push(...page.rows);
    while (page.more && this.ahead.length) {
      page = this.page(MOST);
      all.push(...page.rows);
    }
    await this.finish();
    return all;
  }

  async ping(): Promise<void> {
    await this.db.query("SELECT 1");
  }

  async cancel(): Promise<void> {
    this.running?.abort();
  }

  close(): void {
    this.running?.abort();
    this.db.close().catch(() => {});
  }
}
