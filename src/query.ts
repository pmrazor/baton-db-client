// Query tabs: SQL above, results below.

import { tableBody } from "./cells.ts";
import { complete } from "./complete.ts";
import { openExport } from "./export.ts";
import { t } from "./i18n.ts";
import { dialectOf } from "./dialect.ts";
import { type Client, DbError, type Field, type Kind, type Value } from "./driver.ts";
import { forgetRow, showRow } from "./row.ts";
import { closeSession, isExposed, type Session, sessionOf } from "./sessions.ts";
import { controlsTransaction, danger, mayHoldPassword, onlyReads, splitSql, type Statement, statementAt, tableOf } from "./sql.ts";
import { type Connection, connections, draftOf, dropDraft, history, keepDraft, newId, ready, remember, save, saved } from "./store.ts";
import { connectionOf, databaseOf, errorText, readAgain, refreshTree, selectOf, withPassword } from "./tree.ts";

interface Result {
  title: string;
  sql: string;
  fields: Field[] | null;
  rows: Value[][];
  bytes: number;
  tag: string;
  notices: string[];
  ms: number;
  error: string | null;
  /** The next rows can be fetched. */
  more: boolean;
  /** There were more rows, but they can't be fetched anymore. */
  cut: boolean;
  /** Some values are not whole. */
  shortened: boolean;
}

interface Tab {
  key: string;
  connection: string;
  database: string;
  title: string;
  saved: string | null;
  sql: string;
  results: Result[];
  shown: number;
  running: boolean;
  stopping: boolean;
  startedAt: number;
  usedAt: number;
}

/** What Baton keeps with the tab. The SQL is in the drafts. */
interface Params {
  connection: string;
  database: string;
  title: string;
  saved: string | null;
}

const MAX_ROWS = 19_000;
/** For the results of all tabs together. */
const MAX_BYTES = 12 * 1024 * 1024;

const tabs = new Map<string, Tab>();

const refresh = (tab: Tab): Promise<void> => baton.views.refresh("query", tab.key);

async function openTab(params: Params, sql: string): Promise<Tab> {
  const key = newId();
  const tab = makeTab(key, params, sql);
  await keepDraft(key, sql);
  await baton.views.open({ view: "query", key, title: params.title, params });
  return tab;
}

function makeTab(key: string, params: Params, sql: string): Tab {
  const tab: Tab = { ...params, key, sql, results: [], shown: 0, running: false, stopping: false, startedAt: 0, usedAt: Date.now() };
  tabs.set(key, tab);
  return tab;
}

const tabOf = (key: string): Tab => {
  const tab = tabs.get(key);
  if (!tab) throw new Error(t("Open the query again.", "쿼리를 다시 열어 주세요."));
  return tab;
};

// ── Showing ──────────────────────────────────────────────────────────────────────────────────────────────────────

function table(tab: Tab, result: Result, fields: Field[]): Body {
  return {
    ...tableBody(fields, result.rows, (row) => ({ command: { command: "openRow", args: { tab: tab.key, row } } })),
    more: result.more ? { label: t("Load more rows", "행 더 불러오기"), command: "more", args: { tab: tab.key } } : undefined,
    empty: t("No rows.", "행이 없어요."),
  };
}

function resultBody(tab: Tab, result: Result): Body {
  if (result.error !== null) return { type: "code", text: [result.error, ...result.notices].join("\n\n"), wrap: true };
  if (result.fields?.length) return table(tab, result, result.fields);
  const done = result.tag || t("Done.", "실행했어요.");
  return result.notices.length ? { type: "code", text: [done, ...result.notices].join("\n"), wrap: true } : { type: "message", text: done };
}

const summary = (result: Result): string => {
  if (result.error !== null) return t("Failed", "실패");
  if (!result.fields?.length) return result.tag;
  const rows = result.rows.length;
  const plus = result.more || result.cut ? "+" : "";
  return t(`${rows}${plus} rows`, `${rows}${plus}행`);
};

function results(tab: Tab): Body {
  if (tab.running) {
    return { type: "loading", text: tab.stopping ? t("Stopping…", "멈추는 중…") : t("Running…", "실행하는 중…") };
  }
  if (!tab.results.length) return { type: "message", text: t("⌘/Ctrl+Enter runs the selection or the statement at the cursor.", "⌘/Ctrl+Enter로 선택한 부분이나 커서가 있는 문장을 실행해요.") };
  const shown = resultBody(tab, tab.results[tab.shown]);
  if (tab.results.length === 1) return shown;
  return {
    type: "split",
    direction: "right",
    size: 0.25,
    first: {
      type: "list",
      rows: tab.results.map((result, i) => ({
        id: String(i),
        icon: result.error !== null ? "circle-x" : "check",
        tone: result.error !== null ? "danger" : i === tab.shown ? "accent" : "normal",
        title: result.title,
        detail: summary(result),
        command: { command: "showResult", args: { tab: tab.key, index: i } },
      })),
    },
    second: shown,
  };
}

function banner(tab: Tab, connection: Connection, status: string): Banner {
  const where = [
    connection.name,
    tab.database,
    ...(connection.readOnly ? [t("read-only", "읽기 전용")] : []),
    ...(isExposed(connection) ? [t("not encrypted", "암호화 안 됨")] : []),
  ].join(" · ");
  if (status === "E") {
    return { text: `${where} — ${t("The transaction failed. Roll it back to go on.", "트랜잭션이 실패했어요. 롤백해야 계속할 수 있어요.")}`, tone: "danger" };
  }
  const result = tab.running ? undefined : tab.results[tab.shown];
  const parts = [where];
  if (result) parts.push(summary(result), `${result.ms} ms`);
  if (result?.cut) parts.push(t("the rest was not loaded", "나머지는 불러오지 않았어요"));
  if (result && (result.fields?.length ?? 0) > 100) parts.push(t("only 100 columns fit; double-click a row for all", "열은 100개까지만 보여요. 행을 더블클릭하면 모두 볼 수 있어요"));
  if (result?.fields?.length && result.notices.length) parts.push(result.notices[0]);
  if (status === "T") parts.push(t("a transaction is open", "트랜잭션 진행 중"));
  return { text: parts.join(" · "), tone: status === "T" ? "warn" : "normal" };
}

/** What the user has to know of the transaction. The one of a read-only connection is not theirs. */
function statusOf(tab: Tab, connection: Connection): string {
  const { pg } = sessionOf(tab.key, tab.connection);
  return connection.readOnly || !pg || pg.closed ? "I" : pg.status;
}

baton.views.provide("query", async ({ key, params }) => {
  await ready;
  const tab = tabs.get(key) ?? makeTab(key, params as Params, draftOf(key));
  const connection = connectionOf(tab.connection);
  if (!connection) return { title: tab.title, body: { type: "code", language: "sql", text: tab.sql }, banner: { text: t("Its connection was deleted.", "연결이 삭제된 쿼리예요."), tone: "warn" } };
  const args = { tab: key };
  const status = statusOf(tab, connection);
  const inTransaction = !tab.running && status !== "I";
  return {
    title: tab.title,
    toolbar: [
      tab.running
        ? { icon: "square", label: t("Stop", "멈추기"), command: "stop", args, disabled: tab.stopping }
        : { icon: "play", label: t("Run the selection or the statement at the cursor (⌘/Ctrl+Enter)", "선택한 부분이나 커서가 있는 문장 실행 (⌘/Ctrl+Enter)"), command: "run", args },
      { icon: "list-checks", label: t("Run all", "전체 실행"), command: "run", args: { tab: key, all: true }, disabled: tab.running },
      { icon: "star", label: t("Save the query", "쿼리 저장"), command: "saveQuery", args },
      { icon: "download", label: t("Export the result", "결과 내보내기"), command: "exportResult", args, disabled: tab.running || !tab.results[tab.shown]?.fields?.length },
      ...(inTransaction
        ? ([
            { icon: "check", label: t("Commit", "커밋"), command: "endTransaction", args: { tab: key, sql: "COMMIT" }, disabled: status === "E" },
            { icon: "undo-2", label: t("Roll back", "롤백"), command: "endTransaction", args: { tab: key, sql: "ROLLBACK" } },
          ] satisfies Button[])
        : []),
    ],
    banner: banner(tab, connection, status),
    body: {
      type: "split",
      size: 0.35,
      first: { type: "code", id: "sql", language: "sql", text: tab.sql, placeholder: "SELECT …", submit: { command: "run", args }, complete: { id: "sql", triggers: ["."] } },
      second: results(tab),
    },
  };
});

// ── Running ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The error with the line it is about, like psql shows it. */
function describe(error: unknown, statement: Statement, { sql, stopping }: Tab): string {
  if (!(error instanceof DbError)) return errorText(error);
  // The server uses this code for its own time limits too, and then says so.
  if (error.canceled && stopping) return t("Stopped.", "멈췄어요.");
  const lines = [`${error.severity} ${error.code}: ${error.message}`];
  if (error.position) {
    // Positions count characters, and JavaScript counts some of them as two.
    const before = [...statement.text].slice(0, error.position - 1).join("").length;
    const at = statement.start + before;
    const from = sql.lastIndexOf("\n", at - 1) + 1;
    const to = sql.indexOf("\n", at);
    const label = `LINE ${sql.slice(0, at).split("\n").length}: `;
    const line = sql.slice(from, to < 0 ? undefined : to);
    if (line.length < 500) lines.push("", label + line, `${" ".repeat(label.length + at - from)}^`);
  }
  if (error.detail) lines.push("", `DETAIL: ${error.detail}`);
  if (error.hint) lines.push("", `HINT: ${error.hint}`);
  if (error.where) lines.push("", `CONTEXT: ${error.where}`);
  return lines.join("\n");
}

const pageSize = (): number => Math.round(baton.settings.get("pageSize") ?? 500);

/** Runs one statement. Its connection stays in it if `last` and there may be more rows. */
async function runStatement(session: Session, pg: Client, connection: Connection, statement: Statement, tab: Tab, last: boolean): Promise<Result> {
  const result: Result = {
    title: statement.text.replace(/\s+/g, " ").slice(0, 100),
    sql: statement.text.length <= 100_000 ? statement.text : "",
    fields: null, rows: [], bytes: 0, tag: "", notices: [], ms: 0, error: null, more: false, cut: false, shortened: false,
  };
  const started = Date.now();
  if (connection.readOnly) {
    if (controlsTransaction(statement)) {
      result.error = t("Transactions can't be used in a read-only connection.", "읽기 전용 연결에서는 트랜잭션을 쓸 수 없어요.");
      return result;
    }
    await session.beginReadOnly(pg);
  }
  try {
    const page = await pg.start(statement.text, pageSize());
    Object.assign(result, { fields: pg.fields, rows: page.rows, bytes: page.bytes, tag: pg.tag ?? "", shortened: page.cut.size > 0 });
    result.notices = pg.notices;
    if (page.more && last && onlyReads(statement)) {
      result.more = true;
      session.openResult = true;
    } else {
      result.cut = page.more;
      await session.settle();
    }
  } catch (error) {
    result.notices = pg.notices;
    result.error = describe(error, statement, tab);
    await session.settle().catch(() => {});
  } finally {
    result.ms = Date.now() - started;
  }
  return result;
}

async function execute(tab: Tab, connection: Connection, statements: Statement[]): Promise<void> {
  const session = sessionOf(tab.key, tab.connection);
  const last = statements[statements.length - 1];
  const sql = tab.sql.slice(statements[0].start, last.start + last.text.length);
  let ok = true;
  session.begin();
  session.onSettled = () => {
    for (const result of tab.results) {
      if (result.more) Object.assign(result, { more: false, cut: true });
    }
    refresh(tab);
  };
  try {
    if (session.openResult) await session.settle().catch(() => session.close());
    const pg = await withPassword(connection, () => session.open(connection, tab.database));
    for (const [i, statement] of statements.entries()) {
      if (tab.stopping) break;
      const result = await runStatement(session, pg, connection, statement, tab, i === statements.length - 1);
      tab.results.push(result);
      ok = result.error === null;
      if (!ok) break;
      makeMemory(tab);
    }
  } catch (error) {
    ok = false;
    const text = tab.stopping ? t("Stopped.", "멈췄어요.") : errorText(error);
    tab.results.push({ title: t("Connection", "연결"), sql: "", fields: null, rows: [], bytes: 0, tag: "", notices: [], ms: Date.now() - tab.startedAt, error: text, more: false, cut: false, shortened: false });
  } finally {
    session.end();
    tab.running = false;
    tab.stopping = false;
    tab.shown = Math.max(0, tab.results.length - 1);
  }
  if (tabs.get(tab.key) === tab) await refresh(tab);
  if (session.pg && !session.pg.closed) {
    // Not before a transaction ends: others don't see its tables.
    const changes = statements.some(({ words }) => ["CREATE", "ALTER", "DROP", "COMMIT", "END"].includes(words[0]) || words.includes("INTO") && words[0] === "SELECT");
    readAgain(connection.id, tab.database, changes && session.pg.status === "I");
  }
  await remember({ time: tab.startedAt, connection: connection.id, database: tab.database, sql, ok, ms: Date.now() - tab.startedAt });
  await refreshTree();
}

/** Drops the results of tabs that were not used for long, when all together take too much. */
function makeMemory(current: Tab): void {
  let left = MAX_BYTES;
  for (const tab of [...tabs.values()].sort((a, b) => Number(b === current) - Number(a === current) || b.usedAt - a.usedAt)) {
    let dropped = false;
    // The newest result is the one that is looked at.
    for (const result of [...tab.results].reverse()) {
      left -= result.bytes;
      if (left >= 0 || !result.rows.length || result === current.results.at(-1)) continue;
      Object.assign(result, { rows: [], bytes: 0, more: false, cut: true });
      dropped = true;
    }
    if (dropped && tab !== current) {
      forgetRow(tab.key);
      refresh(tab);
    }
  }
}

async function confirmed(statements: Statement[], connection: Connection): Promise<boolean> {
  if (connection.readOnly || !baton.settings.get("confirm")) return true;
  const risky = statements.map((one) => ({ kind: danger(one), text: one.text })).filter((one) => one.kind);
  if (!risky.length) return true;
  const allRows = risky.some((one) => one.kind === "all-rows");
  return baton.ui.confirm({
    title: allRows ? t("Change all rows of the table?", "테이블의 모든 행을 바꿀까요?") : t("Run SQL that deletes something?", "무언가를 삭제하는 SQL을 실행할까요?"),
    text: `${connection.name} · ${allRows ? t("There is no WHERE.", "WHERE가 없어요.") : ""} ${risky[0].text.slice(0, 300)}`,
    ok: t("Run", "실행"),
    danger: true,
  });
}

/** What to run of the SQL: what is selected, or else the statement at the cursor. All without a cursor, as in Baton 0.3.6. */
function chosen(sql: string, at: CodeSelection | undefined, kind: Kind): Statement[] {
  if (!at) return splitSql(sql, kind);
  if (at.start < at.end) return splitSql(sql.slice(at.start, at.end), kind).map((one) => ({ ...one, start: one.start + at.start }));
  const statements = splitSql(sql, kind);
  const one = statementAt(statements, sql, at.cursor);
  return one ? [one] : [];
}

async function run(tab: Tab, sql: unknown, at?: CodeSelection): Promise<void> {
  if (tab.running) return;
  const connection = connectionOf(tab.connection);
  if (!connection) return;
  if (typeof sql === "string") tab.sql = sql;
  const statements = chosen(tab.sql, at, dialectOf(connection).kind);
  if (!statements.length) return baton.ui.toast(t("There is no SQL to run.", "실행할 SQL이 없어요."), { tone: "warn" });
  // Before asking, so that a second click doesn't run it twice.
  tab.running = true;
  tab.startedAt = tab.usedAt = Date.now();
  if (!(await confirmed(statements, connection).catch(() => false))) {
    tab.running = false;
    return;
  }
  Object.assign(tab, { results: [], shown: 0, stopping: false });
  await refresh(tab);
  // Not awaited: a command may take 10 minutes, and a query longer.
  execute(tab, connection, statements).catch((error) => console.error(error));
  await keepDraft(tab.key, tab.sql);
}

baton.commands.on("run", ({ tab, all }, { values, selections }) => run(tabOf(tab), values.sql, all ? undefined : selections?.sql));

// Baton has these since 0.3.7.
baton.views.complete?.("sql", async ({ key, params, text, offset }) => {
  await ready;
  const { connection, database } = tabs.get(key) ?? (params as Params);
  return complete(text, offset, databaseOf(connection, database), dialectOf(connectionOf(connection) ?? {}).kind);
});

baton.commands.on("stop", async ({ tab: key }) => {
  const tab = tabOf(key);
  if (!tab.running) return;
  tab.stopping = true;
  await refresh(tab);
  await sessionOf(tab.key, tab.connection).stop();
});

baton.commands.on("more", async ({ tab: key }) => {
  const tab = tabOf(key);
  const session = sessionOf(tab.key, tab.connection);
  const result = tab.results.find((one) => one.more);
  const { pg } = session;
  if (!result || !pg || session.busy || tab.running) return;
  session.begin();
  tab.usedAt = Date.now();
  try {
    const page = await pg.fetch(Math.min(pageSize(), MAX_ROWS - result.rows.length));
    for (const row of page.rows) result.rows.push(row);
    result.bytes += page.bytes;
    result.shortened ||= page.cut.size > 0;
    result.more = page.more;
    if (page.more && (result.rows.length >= MAX_ROWS || result.bytes > MAX_BYTES / 2)) Object.assign(result, { more: false, cut: true });
    if (!result.more) await session.settle();
    makeMemory(tab);
  } catch (error) {
    Object.assign(result, { more: false, cut: true });
    await session.settle().catch(() => {});
    throw error;
  } finally {
    session.end();
    await refresh(tab);
  }
});

baton.commands.on("endTransaction", async ({ tab: key, sql }) => {
  const tab = tabOf(key);
  const session = sessionOf(tab.key, tab.connection);
  if (tab.running || session.busy || !session.pg) return;
  session.begin();
  try {
    if (session.openResult) {
      await session.settle();
      session.onSettled?.();
    }
    await session.pg.run(sql);
    if (sql === "COMMIT") readAgain(tab.connection, tab.database, true);
    await baton.ui.toast(sql === "COMMIT" ? t("Committed.", "커밋했어요.") : t("Rolled back.", "롤백했어요."), { tone: "ok" });
  } finally {
    session.end();
    await refresh(tab);
  }
});

baton.commands.on("exportResult", async ({ tab: key }) => {
  const tab = tabOf(key);
  const result = tab.results[tab.shown];
  if (tab.running || !result?.fields?.length) return;
  const { fields, rows } = result;
  const partly = result.more || result.cut;
  const dialect = dialectOf(must(tab.connection));
  await openExport(`q/${key}`, {
    name: tab.title,
    table: tableOf(result.sql, dialect.kind) ?? "result",
    dialect,
    note: partly ? t(`only the ${rows.length} rows that were loaded`, `불러온 ${rows.length}행만 넣었어요`) : null,
    read: async (take) => {
      // Parts, so that formatting a long result doesn't take all of one turn.
      for (let at = 0; at < rows.length || at === 0; at += 2_000) {
        if (!take(fields, rows.slice(at, at + 2_000), result.shortened)) return;
        await new Promise((resolve) => setTimeout(() => resolve(null)));
      }
    },
    stop: async () => {},
    done: async () => {},
  });
});

baton.commands.on("showResult", async ({ tab: key, index }) => {
  const tab = tabOf(key);
  tab.shown = Math.min(index, tab.results.length - 1);
  await refresh(tab);
});

// ── One row ──────────────────────────────────────────────────────────────────────────────────────────────────────

baton.commands.on("openRow", async ({ tab: key, row }) => {
  const tab = tabOf(key);
  const result = tab.results[tab.shown];
  if (result?.fields) await showRow(key, result.fields, result.rows, row);
});

// ── Opening and saving ───────────────────────────────────────────────────────────────────────────────────────────

const must = (id: string): Connection => {
  const connection = connectionOf(id);
  if (!connection) throw new Error(t("Its connection was deleted.", "연결이 삭제됐어요."));
  return connection;
};

baton.commands.on("newQuery", async (args) => {
  await ready;
  const connection = args?.id ? must(args.id) : connections[0];
  if (!connection) return baton.commands.run("addConnection");
  await openTab({ connection: connection.id, database: connection.database, title: connection.name, saved: null }, "");
  // For the completions. Only for a connection that is new to the side bar.
  if (!databaseOf(connection.id, connection.database)) readAgain(connection.id, connection.database, false);
});

/** Opens a tab with SQL that was made elsewhere. It doesn't run. */
export async function openSql(connection: string, database: string, title: string, sql: string): Promise<void> {
  must(connection);
  await openTab({ connection, database, title, saved: null }, sql);
}

baton.commands.on("writeSelect", async ({ connection, database, schema, name }) => {
  must(connection);
  await openTab({ connection, database, title: name, saved: null }, selectOf(connection, schema, name));
});

baton.commands.on("openHistory", async ({ id }) => {
  const entry = history.find((one) => one.id === id);
  if (!entry) return;
  await openTab({ connection: entry.connection, database: entry.database, title: must(entry.connection).name, saved: null }, entry.sql);
});

baton.commands.on("clearHistory", async () => {
  if (!(await baton.ui.confirm({ title: t("Clear the history?", "실행 기록을 모두 지울까요?"), ok: t("Clear", "지우기"), danger: true }))) return;
  history.length = 0;
  await save("history");
  await refreshTree();
});

baton.commands.on("saveQuery", async ({ tab: key }, { values }) => {
  const tab = tabOf(key);
  if (typeof values.sql === "string") tab.sql = values.sql;
  if (!tab.sql.trim()) return baton.ui.toast(t("There is no SQL to save.", "저장할 SQL이 없어요."), { tone: "warn" });
  const old = saved.find((one) => one.id === tab.saved);
  if (old) {
    old.sql = tab.sql;
  } else {
    if (mayHoldPassword(tab.sql)) {
      const text = t("Saved queries are not encrypted.", "저장한 쿼리는 암호화하지 않아요.");
      if (!(await baton.ui.confirm({ title: t("Save SQL with a password in it?", "비밀번호가 든 SQL을 저장할까요?"), text }))) return;
    }
    const name = (await baton.ui.input({ title: t("Name of the query", "쿼리 이름"), value: tab.saved ? tab.title : "" }))?.trim();
    if (!name) return;
    const query = { id: newId(), name, connection: tab.connection, database: tab.database, sql: tab.sql };
    saved.push(query);
    tab.saved = query.id;
    tab.title = name;
  }
  await save("saved");
  await keepDraft(tab.key, tab.sql);
  await baton.ui.toast(t("Saved.", "저장했어요."), { tone: "ok" });
  await Promise.all([refresh(tab), refreshTree()]);
});

baton.commands.on("openSaved", async ({ id }) => {
  const query = saved.find((one) => one.id === id);
  if (!query) return;
  must(query.connection);
  const open = [...tabs.values()].find((one) => one.saved === id);
  const params: Params = { connection: query.connection, database: query.database, title: query.name, saved: id };
  if (open) await baton.views.open({ view: "query", key: open.key, title: query.name, params });
  else await openTab(params, query.sql);
});

baton.commands.on("renameSaved", async ({ id }) => {
  const query = saved.find((one) => one.id === id);
  const name = query && (await baton.ui.input({ title: t("Name of the query", "쿼리 이름"), value: query.name }))?.trim();
  if (!query || !name) return;
  query.name = name;
  await save("saved");
  await refreshTree();
});

baton.commands.on("deleteSaved", async ({ id }) => {
  const at = saved.findIndex((one) => one.id === id);
  if (at < 0) return;
  const title = t(`Delete the query ${saved[at].name}?`, `${saved[at].name} 쿼리를 삭제할까요?`);
  if (!(await baton.ui.confirm({ title, ok: t("Delete", "삭제"), danger: true }))) return;
  saved.splice(saved.findIndex((one) => one.id === id), 1);
  await save("saved");
  await refreshTree();
});

/** The tab was closed: its connection goes, and with it what was not committed. */
export async function closeQuery(key: string): Promise<void> {
  const tab = tabs.get(key);
  if (!tab) return;
  const connection = connectionOf(tab.connection);
  const open = connection !== undefined && !tab.running && statusOf(tab, connection) !== "I";
  // Ends the loop over its statements.
  tab.stopping = true;
  tabs.delete(key);
  await closeSession(key);
  await dropDraft(key);
  await forgetRow(key);
  if (open) await baton.ui.toast(t(`${tab.title}: the open transaction was rolled back.`, `${tab.title}: 진행 중이던 트랜잭션을 롤백했어요.`), { tone: "warn" });
}
