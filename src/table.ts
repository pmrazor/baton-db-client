// The tab of one table: its rows with a filter, its structure, and the tab where a row is changed.

import { MAX_COLUMNS, tableBody } from "./cells.ts";
import { type Dialect, dialectOf, tableName } from "./dialect.ts";
import { type Client, DbError, type Field, type Value } from "./driver.ts";
import { type Change, condition, deleteSql, insertSql, type KeyPart, keyCondition, OPERATORS, type Operator, typedValue, updateSql } from "./edit.ts";
import { openExport } from "./export.ts";
import { t } from "./i18n.ts";
import { openSql } from "./query.ts";
import { forgetRow, showRow } from "./row.ts";
import { closeSession, isExposed, sessionOf } from "./sessions.ts";
import { type Connection, ready } from "./store.ts";
import { type Constraint, createSql, type FullColumn, keyOf, readStructure, type Structure } from "./structure.ts";
import { connectionOf, errorText, selectOf, withPassword } from "./tree.ts";

interface Params {
  connection: string;
  database: string;
  schema: string;
  name: string;
  structure?: boolean;
  /** Shows only the rows where this SQL is true. Not kept with the tab. */
  where?: string;
}

interface Filter {
  column: string;
  operator: Operator;
  value: string;
  /** More conditions, as SQL. */
  where: string;
  order: string;
  descending: boolean;
}

interface Tab extends Params {
  key: string;
  about: Structure | null;
  fields: Field[];
  rows: Value[][];
  bytes: number;
  more: boolean;
  /** Columns with bytes in some rows, though their type doesn't say so. */
  blobs: Set<number>;
  /** Counts up when the rows are read anew: a cell that was opened before is of another row then. */
  generation: number;
  filter: Filter;
  /** Counts up to put the filter into the form anew. */
  version: number;
  mode: "rows" | "structure";
  state: "new" | "loading" | "ready";
  stopping: boolean;
  error: string | null;
  usedAt: number;
}

/** A row that is changed or added. */
interface Record_ {
  about: Structure;
  /** `null` for a new row. */
  before: Value[] | null;
  /** Columns whose value isn't here as a whole. */
  cut: Set<number>;
  /** What was typed so far, on all pages. */
  typed: Record<string, any>;
  page: number;
  version: number;
  error: string | null;
  saving: boolean;
}

const MAX_ROWS = 10_000;
const MAX_TAB_BYTES = 4 * 1024 * 1024;
/** For all tabs together. */
const MAX_BYTES = 8 * 1024 * 1024;
/** A longer value isn't changed here: Baton's inputs hold 100,000 characters. */
const MAX_EDIT = 50_000;

const noFilter = (): Filter => ({ column: "", operator: "contains", value: "", where: "", order: "", descending: false });

const tabs = new Map<string, Tab>();
const records = new Map<string, Record_>();

const refresh = (tab: Tab): Promise<void> => baton.views.refresh("table", tab.key);

function makeTab(key: string, params: Params): Tab {
  const { connection, database, schema, name } = params;
  const tab: Tab = {
    key, connection, database, schema, name, about: null, fields: [], rows: [], bytes: 0, more: false, blobs: new Set(), generation: 0, filter: noFilter(), version: 0,
    mode: params.structure ? "structure" : "rows", state: "new", stopping: false, error: null, usedAt: Date.now(),
  };
  tabs.set(key, tab);
  return tab;
}

function tabOf(key: string): Tab {
  const tab = tabs.get(key);
  if (!tab) throw new Error(t("Open the table again.", "테이블을 다시 열어 주세요."));
  return tab;
}

function connectionFor(tab: Tab): Connection {
  const connection = connectionOf(tab.connection);
  if (!connection) throw new Error(t("Its connection was deleted.", "연결이 삭제됐어요."));
  return connection;
}

const dialectFor = (tab: Tab): Dialect => dialectOf(connectionFor(tab));
/** The table's name as SQL. */
const nameFor = (tab: Tab): string => tableName(dialectFor(tab), tab.schema, tab.name);

const describe = (error: unknown): string =>
  error instanceof DbError ? [[error.code, error.message].filter(Boolean).join(": "), error.detail, error.hint].filter(Boolean).join(" · ") : errorText(error);

/** Uses the connection of the tab. */
const use = <T>(tab: Tab, work: (pg: Client) => Promise<T>): Promise<T> => {
  const connection = connectionFor(tab);
  tab.usedAt = Date.now();
  return withPassword(connection, () => sessionOf(`table/${tab.key}`, tab.connection).use(connection, tab.database, work));
};

// ── Rows ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const pageSize = (): number => Math.round(baton.settings.get("pageSize") ?? 500);

function rowsSql(tab: Tab, about: Structure, limit: number | null, offset: number, columns = about.columns): string {
  const { column, operator, value, where, order, descending } = tab.filter;
  const dialect = dialectFor(tab);
  const quoteName = dialect.quoteName;
  const conditions: string[] = [];
  if (column && (value !== "" || operator.startsWith("is "))) conditions.push(condition(dialect, column, operator, value));
  // On lines of its own, so that a comment in it ends.
  if (where.trim()) conditions.push(`(\n${where}\n)`);
  // By the key too, or rows could come twice or never on the next page.
  const sorted = [...(order ? [`${quoteName(order)}${descending ? " DESC" : ""}`] : []), ...keyOf(about).filter((one) => one.name !== order).map((one) => quoteName(one.name))];
  return [
    `SELECT ${columns.map((one) => quoteName(one.name)).join(", ") || "*"}`,
    `FROM ${nameFor(tab)}`,
    ...(conditions.length ? [`WHERE ${conditions.join("\n  AND ")}`] : []),
    ...(sorted.length ? [`ORDER BY ${sorted.join(", ")}`] : []),
    ...(limit === null ? [] : [`LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ""}`]),
  ].join("\n");
}

/** Reads the rows again, or those after the ones that are here. */
async function load(tab: Tab, next = false): Promise<void> {
  if (tab.state === "loading") return;
  tab.state = "loading";
  tab.stopping = false;
  tab.error = null;
  await refresh(tab);
  const have = next ? tab.rows.length : 0;
  // After a change, as many as before.
  const wanted = next ? Math.min(pageSize(), MAX_ROWS - have) : Math.max(pageSize(), Math.min(tab.rows.length, MAX_ROWS));
  try {
    await use(tab, async (pg) => {
      if (!next || !tab.about) tab.about = await readStructure(pg, tab.schema, tab.name);
      if (!tab.about) throw new Error(t("This table doesn't exist anymore.", "더 이상 없는 테이블이에요."));
      // One more tells whether there are more.
      const page = await pg.start(rowsSql(tab, tab.about, wanted + 1, have), wanted + 1);
      tab.fields = pg.fields ?? [];
      await pg.finish();
      const more = page.more || page.rows.length > wanted;
      page.rows.length = Math.min(page.rows.length, wanted);
      // A new list: a row of the old one may be open in its own tab.
      tab.rows = next ? [...tab.rows, ...page.rows] : page.rows;
      tab.bytes = (next ? tab.bytes : 0) + page.bytes;
      tab.blobs = new Set([...(next ? tab.blobs : []), ...(page.blobs ?? [])]);
      if (!next) tab.generation += 1;
      tab.more = more && tab.rows.length < MAX_ROWS && tab.bytes < MAX_TAB_BYTES;
    });
  } catch (error) {
    tab.error = tab.stopping ? t("Stopped.", "멈췄어요.") : describe(error);
    if (!next) Object.assign(tab, { rows: [], bytes: 0, more: false });
  }
  tab.state = "ready";
  makeMemory(tab);
  if (tabs.get(tab.key) === tab) await refresh(tab);
}

/** Empties the tabs that were not used for long, when all together take too much. */
function makeMemory(current: Tab): void {
  let left = MAX_BYTES - current.bytes;
  for (const tab of [...tabs.values()].sort((a, b) => b.usedAt - a.usedAt)) {
    if (tab === current || tab.state !== "ready") continue;
    left -= tab.bytes;
    if (left >= 0 || !tab.rows.length) continue;
    Object.assign(tab, { rows: [], bytes: 0, more: false, state: "new" });
    refresh(tab);
  }
}

/** Why rows can't be changed, or `null` if they can. */
function whyNot(tab: Tab, connection: Connection): string | null {
  if (connection.readOnly) return t("read-only", "읽기 전용");
  if (!tab.about) return "";
  if (!["r", "p"].includes(tab.about.kind)) return t("only tables can be edited", "테이블만 수정할 수 있어요");
  if (!keyOf(tab.about).length) return t("no primary key, so rows can't be edited", "기본 키가 없어 행을 수정할 수 없어요");
  return null;
}

const operatorName: Record<Operator, string> = {
  contains: t("contains", "포함"), "=": "=", "<>": "≠", ">": ">", ">=": "≥", "<": "<", "<=": "≤", "is null": "IS NULL", "is not null": "IS NOT NULL",
};

function filterForm(tab: Tab, about: Structure): Body {
  const { filter } = tab;
  const args = { tab: tab.key };
  const columns = about.columns.map((one) => ({ value: one.name }));
  return {
    type: "form",
    fields: [
      {
        type: "row",
        fields: [
          { type: "select", id: "column", label: t("Column", "컬럼"), value: filter.column || columns[0]?.value, options: columns },
          { type: "select", id: "operator", label: t("Condition", "조건"), value: filter.operator, options: OPERATORS.map((value) => ({ value, label: operatorName[value] })), small: true },
          { type: "text", id: "value", label: t("Value", "값"), value: filter.value },
        ],
      },
      {
        type: "row",
        fields: [
          { type: "text", id: "where", label: t("More conditions (SQL)", "추가 조건 (SQL)"), value: filter.where, placeholder: "price > 100 AND …" },
          { type: "select", id: "order", label: t("Sort by", "정렬"), value: filter.order, options: [{ value: "", label: t("(key)", "(기본 키)") }, ...columns] },
          { type: "check", id: "descending", label: t("Descending", "내림차순"), value: filter.descending },
        ],
      },
    ],
    buttons: [
      { label: t("Apply", "적용"), command: "filterRows", args, primary: true },
      { label: t("Clear", "지우기"), command: "clearFilter", args },
    ],
    submit: { command: "filterRows", args },
  };
}

function rowsBody(tab: Tab, connection: Connection, about: Structure): Body {
  const editable = whyNot(tab, connection) === null;
  // Menus take room in the message; without them for very long lists.
  const menus = tab.rows.length <= 2_000;
  return {
    type: "split",
    size: 0.25,
    first: filterForm(tab, about),
    second: {
      ...tableBody(tab.fields, tab.rows, (row) => {
        const args = { tab: tab.key, row };
        return {
          id: `${tab.generation}/${row}`,
          command: { command: editable ? "editRow" : "viewRow", args },
          menu: menus
            ? [
                { label: t("Show whole values", "전체 값 보기"), command: "viewRow", args },
                ...keyButtons(tab, about, row),
                ...(editable
                  ? [
                      { label: t("Edit…", "수정…"), command: "editRow", args },
                      { label: t("Delete…", "삭제…"), command: "deleteRow", args, danger: true },
                    ]
                  : []),
              ]
            : undefined,
        };
      }, (i) => (editable && canEditCells(tab, about.columns[i], i) ? { editable: true, nullable: !about.columns[i].notNull } : {})),
      edit: editable ? { command: "editCell", args: { tab: tab.key } } : undefined,
      more: tab.more ? { label: t("Load more rows", "행 더 불러오기"), command: "moreRows", args: { tab: tab.key } } : undefined,
      empty: t("No rows.", "행이 없어요."),
    },
  };
}

const canEditCells = (tab: Tab, column: FullColumn, i: number): boolean => !column.fixed && !column.binary && !tab.blobs.has(i);

/** Go to the rows that a row refers to with a foreign key, and to those that refer to it. */
function keyButtons(tab: Tab, about: Structure, row: number): Button[] {
  const values = tab.rows[row];
  const label = (other: { schema: string; name: string }): string => (other.schema === tab.schema ? other.name : `${other.schema}.${other.name}`);
  const valuesOf = (columns: string[]): Value[] | null => {
    const found = columns.map((name) => values?.[about.columns.findIndex((one) => one.name === name)]);
    return found.every((one) => typeof one === "string" && one.length <= 1_000) ? (found as Value[]) : null;
  };
  const buttons: Button[] = [];
  for (const one of about.constraints.filter((one) => one.kind === "f" && one.table).slice(0, 10)) {
    if (!valuesOf(one.columns)) continue;
    const columns = one.columns.join(", ");
    buttons.push({ icon: "arrow-right", label: t(`Go to ${label(one.table!)} (${columns})`, `${label(one.table!)}에서 보기 (${columns})`), command: "followKey", args: { tab: tab.key, row, key: one.name, incoming: false } });
  }
  for (const one of about.incoming.filter((one) => one.table).slice(0, 10)) {
    if (!valuesOf(one.references)) continue;
    buttons.push({ icon: "arrow-left", label: t(`Rows of ${label(one.table!)} that refer to it`, `이 행을 참조하는 ${label(one.table!)}의 행`), command: "followKey", args: { tab: tab.key, row, key: one.name, incoming: true } });
  }
  return buttons;
}

baton.commands.on("followKey", async ({ tab: key, row, key: name, incoming }) => {
  const tab = tabOf(key);
  const about = tab.about;
  const one = about && (incoming ? about.incoming : about.constraints).find((each) => each.name === name && each.table);
  const values = tab.rows[row];
  if (!about || !one?.table || !values) throw new Error(t("Reload the table and try again.", "테이블을 새로고침한 뒤 다시 해 주세요."));
  // A foreign key that refers to this table has its own columns there and ours in `references`.
  const [here, there] = incoming ? [one.references, one.columns] : [one.columns, one.references];
  const pairs = here.map((column, i): KeyPart => {
    const at = about.columns.findIndex((each) => each.name === column);
    return [there[i], values[at] ?? null, about.columns[at]?.binary];
  });
  if (pairs.some(([, value]) => value === null)) throw new Error(t("This row refers to nothing.", "이 행은 참조하는 값이 없어요."));
  await openTable({ connection: tab.connection, database: tab.database, ...one.table, structure: false, where: keyCondition(dialectFor(tab), pairs) });
});

// ── Structure ────────────────────────────────────────────────────────────────────────────────────────────────────

function structureBody(tab: Tab, about: Structure): Body {
  const constraint = (one: Constraint, incoming: boolean): Row => ({
    id: `${incoming ? "in" : "own"}/${one.table?.schema}/${one.table?.name}/${one.name}`,
    icon: one.kind === "p" ? "star" : one.kind === "f" ? "arrow-right" : "check",
    title: incoming ? `${one.table?.schema}.${one.table?.name}` : one.name,
    subtitle: one.definition,
    tooltip: one.definition,
    command: one.table ? { command: "openTable", args: { connection: tab.connection, database: tab.database, ...one.table, structure: true } } : undefined,
  });
  const named = (kind: string, icon: IconName, list: { name: string; definition: string }[]): Row[] =>
    list.map((one) => ({ id: `${kind}/${one.name}`, icon, title: one.name, subtitle: one.definition.replace(/^CREATE (UNIQUE )?INDEX \S+ ON /, "$1"), tooltip: one.definition }));
  const sections: Section[] = [
    { id: "constraints", title: t("Constraints and keys", "제약 조건과 키"), rows: about.constraints.map((one) => constraint(one, false)) },
    { id: "indexes", title: t("Indexes", "인덱스"), rows: named("index", "sort-ascending", about.indexes) },
    { id: "incoming", title: t("Referred to by", "이 테이블을 참조하는 곳"), rows: about.incoming.map((one) => constraint(one, true)) },
    { id: "triggers", title: t("Triggers", "트리거"), rows: named("trigger", "workflow", about.triggers) },
  ];
  return {
    type: "split",
    direction: "right",
    size: 0.55,
    first: {
      type: "split",
      size: 0.55,
      first: {
        type: "table",
        columns: [{ title: t("Column", "컬럼") }, { title: t("Type", "타입") }, { title: "NULL", width: 60 }, { title: t("Default", "기본값") }, { title: t("Key", "키"), width: 50 }, { title: t("Comment", "설명") }],
        rows: about.columns.map((one) => ({
          id: one.name,
          cells: [one.name, one.type, one.notNull ? "" : "✓", one.generated ? `= ${one.default}` : one.identity ? "IDENTITY" : (one.default ?? ""), one.key ?? "", one.comment ?? ""],
        })),
      },
      second: { type: "list", sections: sections.filter((one) => one.rows?.length) },
    },
    second: { type: "code", language: "sql", text: createSql(about) },
  };
}

// ── The tab ──────────────────────────────────────────────────────────────────────────────────────────────────────

baton.views.provide("table", async ({ key, params }) => {
  await ready;
  const tab = tabs.get(key) ?? makeTab(key, params as Params);
  const title = tab.name;
  const args = { tab: key };
  const connection = connectionOf(tab.connection);
  if (!connection) return { title, body: { type: "message", text: t("Its connection was deleted.", "연결이 삭제됐어요."), tone: "warn" } };
  const loading = tab.state === "loading";
  const reason = whyNot(tab, connection);

  const text = [connection.name, tab.database, `${tab.schema}.${tab.name}`];
  if (isExposed(connection)) text.push(t("not encrypted", "암호화 안 됨"));
  if (tab.state === "ready" && tab.mode === "rows" && !tab.error) text.push(t(`${tab.rows.length}${tab.more ? "+" : ""} rows`, `${tab.rows.length}${tab.more ? "+" : ""}행`));
  if (reason) text.push(reason);
  if (tab.fields.length > MAX_COLUMNS && tab.mode === "rows") text.push(t("only 100 columns fit", "열은 100개까지만 보여요"));

  let body: Body;
  if (loading) body = { type: "loading", text: tab.stopping ? t("Stopping…", "멈추는 중…") : t("Loading…", "불러오는 중…") };
  // Not by itself: Baton opens the tabs of the last time again, and that shouldn't connect to servers.
  else if (tab.state === "new") body = { type: "message", text: t("The rows are not loaded.", "아직 불러오지 않았어요."), button: { label: t("Load", "불러오기"), command: "reloadTable", args } };
  else if (!tab.about) body = { type: "message", text: tab.error ?? "", tone: "danger", button: { label: t("Try again", "다시 시도"), command: "reloadTable", args } };
  else body = tab.mode === "structure" ? structureBody(tab, tab.about) : rowsBody(tab, connection, tab.about);

  return {
    title,
    version: tab.version,
    toolbar: [
      loading
        ? { icon: "square", label: t("Stop", "멈추기"), command: "stopTable", args, disabled: tab.stopping }
        : { icon: "refresh-cw", label: t("Reload", "새로고침"), command: "reloadTable", args },
      tab.mode === "rows"
        ? { icon: "list-checks", label: t("Show the structure", "구조 보기"), command: "switchTable", args: { tab: key, mode: "structure" } }
        : { icon: "rows-2", label: t("Show rows", "데이터 보기"), command: "switchTable", args: { tab: key, mode: "rows" } },
      { icon: "plus", label: t("Add a row", "행 추가"), command: "addRow", args, disabled: loading || reason !== null },
      { icon: "square-terminal", label: t("Open as a query", "쿼리로 열기"), command: "tableToQuery", args, disabled: loading || !tab.about },
      { icon: "download", label: t("Export the rows", "데이터 내보내기"), command: "exportTable", args, disabled: loading || !tab.about },
    ],
    banner: tab.error && tab.about ? { text: tab.error, tone: "danger" } : { text: text.join(" · ") },
    body,
  };
});

baton.commands.on("openTable", (params: Params) => openTable(params));

async function openTable(params: Params): Promise<void> {
  const { connection, database, schema, name, structure, where } = params;
  // One tab for each table. The names are at most 63 bytes each.
  const key = [connection, database, schema, name].map(encodeName).join("/");
  const old = tabs.get(key);
  const tab = old ?? makeTab(key, params);
  if (structure !== undefined || !old) tab.mode = structure ? "structure" : "rows";
  const filtered = typeof where === "string" && tab.state !== "loading";
  if (filtered) {
    Object.assign(tab, { filter: { ...noFilter(), where }, version: tab.version + 1, rows: [] });
  }
  await baton.views.open({ view: "table", key, title: name, params: { connection, database, schema, name, structure } });
  if (tab.state === "new" || filtered) load(tab).catch((error) => console.error(error));
  else await refresh(tab);
}

const encodeName = (name: string): string => name.replaceAll("~", "~0").replaceAll("/", "~1");

baton.commands.on("reloadTable", ({ tab }) => load(tabOf(tab)));
baton.commands.on("moreRows", ({ tab }) => load(tabOf(tab), true));

baton.commands.on("stopTable", async ({ tab: key }) => {
  const tab = tabOf(key);
  tab.stopping = true;
  await refresh(tab);
  await sessionOf(`table/${key}`, tab.connection).stop();
});

baton.commands.on("switchTable", async ({ tab: key, mode }) => {
  const tab = tabOf(key);
  tab.mode = mode;
  await refresh(tab);
});

baton.commands.on("filterRows", async ({ tab: key }, { values }) => {
  const tab = tabOf(key);
  if (tab.state === "loading") return;
  const { column, operator, value, where, order, descending } = values;
  tab.filter = { column, operator, value, where, order, descending };
  tab.rows = [];
  await load(tab);
});

baton.commands.on("clearFilter", async ({ tab: key }) => {
  const tab = tabOf(key);
  if (tab.state === "loading") return;
  tab.filter = noFilter();
  tab.version += 1;
  tab.rows = [];
  await load(tab);
});

baton.commands.on("tableToQuery", async ({ tab: key }) => {
  const tab = tabOf(key);
  if (tab.about) await openSql(tab.connection, tab.database, tab.name, `${rowsSql(tab, tab.about, pageSize(), 0)};\n`);
});

baton.commands.on("exportTable", async ({ tab: key }) => {
  const tab = tabOf(key);
  const about = tab.about;
  if (!about) return;
  // A connection of its own, so that the tab can go on loading and editing.
  const session = `export/${key}`;
  const filtered = tab.filter.where.trim() !== "" || (tab.filter.column !== "" && (tab.filter.value !== "" || tab.filter.operator.startsWith("is ")));
  const dialect = dialectFor(tab);
  const sql = rowsSql(tab, about, null, 0, about.columns.filter((one) => !one.implicit));
  await openExport(`t/${key}`, {
    name: tab.name,
    table: nameFor(tab),
    dialect,
    note: filtered ? t("with the filter of the table", "테이블의 필터를 적용했어요") : null,
    read: (take) => {
      const connection = connectionFor(tab);
      return withPassword(connection, () =>
        sessionOf(session, tab.connection).use(connection, tab.database, async (pg) => {
          if (dialect.beginExport) await pg.run(dialect.beginExport);
          try {
            let page = await pg.start(sql, 500);
            while ((await take(pg.fields ?? [], page.rows, page.cut.size > 0)) && page.more) page = await pg.fetch(1_000);
          } finally {
            if (dialect.beginExport && !pg.closed) {
              await pg.finish();
              await pg.run("COMMIT");
            }
          }
        }),
      );
    },
    stop: () => sessionOf(session, tab.connection).stop(),
    done: () => closeSession(session),
  });
});

baton.commands.on("writeSelect", ({ connection, database, schema, name }) => openSql(connection, database, name, selectOf(connection, schema, name)));

baton.commands.on("viewRow", async ({ tab: key, row }) => {
  const tab = tabOf(key);
  await showRow(`table/${key}`, tab.fields, tab.rows, row);
});

export async function closeTable(key: string): Promise<void> {
  tabs.delete(key);
  await closeSession(`table/${key}`);
  await forgetRow(`table/${key}`);
}

// ── Changing rows ────────────────────────────────────────────────────────────────────────────────────────────────

const refreshRecord = (key: string): Promise<void> => baton.views.refresh("record", key);

/** The key of a row that is shown. */
function rowKey(tab: Tab, about: Structure, row: number): KeyPart[] {
  const values = tab.rows[row];
  if (!values) throw new Error(t("Reload the table and try again.", "테이블을 새로고침한 뒤 다시 해 주세요."));
  return keyOf(about).map((one) => [one.name, values[about.columns.indexOf(one)], one.binary]);
}

/** The table, if its rows can be changed. */
function editable(tab: Tab): Structure {
  const reason = whyNot(tab, connectionFor(tab));
  if (reason !== null || !tab.about) throw new Error(reason || t("Reload the table and try again.", "테이블을 새로고침한 뒤 다시 해 주세요."));
  return tab.about;
}

async function openRecord(tab: Tab, record: Pick<Record_, "about" | "before" | "cut">): Promise<void> {
  const version = (records.get(tab.key)?.version ?? 0) + 1;
  records.set(tab.key, { ...record, typed: {}, page: 0, version, error: null, saving: false });
  await baton.views.open({ view: "record", key: tab.key, title: tab.name, params: null });
  await refreshRecord(tab.key);
}

baton.commands.on("addRow", async ({ tab: key }) => {
  const tab = tabOf(key);
  await openRecord(tab, { about: editable(tab), before: null, cut: new Set() });
});

baton.commands.on("editRow", async ({ tab: key, row }) => {
  const tab = tabOf(key);
  const about = editable(tab);
  const dialect = dialectFor(tab);
  const where = keyCondition(dialect, rowKey(tab, about, row));
  // Again from the server: the list may be old, and long values are cut in it.
  const page = await use(tab, async (pg) => {
    const found = await pg.start(`SELECT ${about.columns.map((one) => dialect.quoteName(one.name)).join(", ")} FROM ${nameFor(tab)} WHERE ${where}`, 2);
    await pg.finish();
    return found;
  });
  if (page.rows.length !== 1) throw new Error(t("This row doesn't exist anymore. Reload the table.", "더 이상 없는 행이에요. 테이블을 새로고침해 주세요."));
  await openRecord(tab, { about, before: page.rows[0], cut: new Set([...page.cut, ...(page.blobs ?? [])]) });
});

/** Whether the value of a column can be typed. */
const canType = (record: Record_, column: FullColumn, i: number): boolean => !column.fixed && !column.binary && !record.cut.has(i) && (record.before?.[i]?.length ?? 0) <= MAX_EDIT;

/** A view takes 100 inputs, and a column up to three: a row, its text and its NULL box. */
const PER_PAGE = 30;

function columnField(record: Record_, column: FullColumn, i: number): Field_ {
  const value = record.before?.[i] ?? null;
  const label = `${column.name} · ${column.type}${column.key ? ` · ${t("key", "기본 키")}` : ""}`;
  if (!canType(record, column, i)) {
    const why = column.fixed
      ? t("set by the server", "서버가 정하는 값이에요")
      : column.binary
        ? t("bytes and columns without a type can't be edited here", "바이너리 값이나 타입이 없는 컬럼은 여기서 수정할 수 없어요")
        : t("too long to edit here", "너무 길어서 여기서는 수정할 수 없어요");
    return { type: "note", text: `${label}: ${value === null ? "" : `${value.slice(0, 100)} `}(${why})`, tone: "muted" };
  }
  const typed: string = record.typed[`v${i}`] ?? value ?? "";
  // An input of one line would change line breaks, and holds 1,000 characters.
  const multiline = typed.length > 200 || typed !== typed.replace(/\s+/g, " ").trim() || /^(jsonb?|xml)$/.test(column.type);
  const placeholder = record.before ? (value === null ? "NULL" : "") : column.default !== null || column.identity ? t("(default)", "(기본값)") : column.notNull ? t("(required)", "(필수)") : "NULL";
  const input: TextField = { type: "text", id: `v${i}`, label, value: typed, multiline, placeholder };
  if (column.notNull || !record.before) return input;
  return { type: "row", fields: [input, { type: "check", id: `n${i}`, label: "NULL", value: record.typed[`n${i}`] ?? value === null }] };
}
type Field_ = FormBody["fields"][number];

baton.views.provide("record", ({ key }) => {
  const [tab, record] = [tabs.get(key), records.get(key)];
  if (!tab || !record) return { body: { type: "message", text: t("Double-click a row of a table.", "테이블의 행을 더블클릭하면 여기서 수정해요.") } };
  const args = { tab: key };
  const { about, before, page } = record;
  const pages = Math.ceil(about.columns.length / PER_PAGE);
  const hint = before
    ? t("The SQL is shown before anything is changed.", "저장하기 전에 실행할 SQL을 보여줘요.")
    : t("Empty fields get their default value or NULL.", "비워 둔 칸에는 기본값이나 NULL이 들어가요.");
  return {
    title: before ? t(`${tab.name}: edit`, `${tab.name} 수정`) : t(`${tab.name}: new row`, `${tab.name} 행 추가`),
    version: `${record.version}/${page}`,
    toolbar:
      pages > 1
        ? [
            { icon: "chevron-left", label: t("Previous columns", "이전 컬럼"), command: "recordPage", args: { tab: key, page: page - 1 }, disabled: page === 0 },
            { icon: "chevron-right", label: t("Next columns", "다음 컬럼"), command: "recordPage", args: { tab: key, page: page + 1 }, disabled: page + 1 >= pages },
          ]
        : [],
    banner: record.error ? { text: record.error, tone: "danger" } : { text: pages > 1 ? `${hint} (${page + 1}/${pages})` : hint },
    body: {
      type: "form",
      fields: about.columns.map((column, i) => ({ column, i })).slice(page * PER_PAGE, (page + 1) * PER_PAGE).map(({ column, i }) => columnField(record, column, i)),
      buttons: [
        { label: before ? t("Save…", "저장…") : t("Add…", "추가…"), command: "saveRow", args, primary: true, disabled: record.saving },
        { label: t("Undo changes", "되돌리기"), command: "resetRow", args },
        ...(before ? [{ label: t("Delete…", "삭제…"), command: "deleteRecord", args, danger: true, disabled: record.saving }] : []),
      ],
      submit: { command: "saveRow", args },
    },
  };
});

function recordOf(key: string): Record_ {
  const record = records.get(key);
  if (!record) throw new Error(t("Open the row again.", "행을 다시 열어 주세요."));
  return record;
}

baton.commands.on("recordPage", async ({ tab: key, page }, { values }) => {
  const record = recordOf(key);
  Object.assign(record.typed, values);
  record.page = page;
  await refreshRecord(key);
});

baton.commands.on("resetRow", async ({ tab: key }) => {
  const record = recordOf(key);
  Object.assign(record, { typed: {}, error: null, version: record.version + 1 });
  await refreshRecord(key);
});

/** Runs SQL that has to change exactly one row; if it doesn't, nothing is changed. */
async function changeOne(tab: Tab, sql: string): Promise<void> {
  await use(tab, async (pg) => {
    await pg.run("BEGIN");
    try {
      await pg.run(sql);
      const changed = pg.affected ?? 0;
      if (changed !== 1) {
        throw new Error(
          changed === 0
            ? t("Nothing was changed: someone changed or deleted this row meanwhile. Reload the table.", "저장하지 않았어요. 그 사이에 누군가 이 행을 바꾸거나 지웠어요. 테이블을 새로고침해 주세요.")
            : t(`Nothing was changed: it would have changed ${changed} rows.`, `저장하지 않았어요. ${changed}개 행이 바뀔 뻔했어요.`),
        );
      }
      await pg.run("COMMIT");
    } catch (error) {
      if (!pg.closed && pg.status !== "I") await pg.run("ROLLBACK").catch(() => pg.close());
      throw error;
    }
  });
}

function changesOf(record: Record_, before: Value[]): Change[] {
  return record.about.columns.flatMap((column, i) => {
    const typed = record.typed[`v${i}`];
    if (typeof typed !== "string" || !canType(record, column, i)) return [];
    const after = typedValue(column, before[i], typed, record.typed[`n${i}`]);
    return after === before[i] ? [] : [{ column: column.name, before: before[i], after }];
  });
}

const keyOfRecord = (record: Record_, before: Value[]): KeyPart[] => keyOf(record.about).map((one) => [one.name, before[record.about.columns.indexOf(one)], one.binary]);

/** Shows the SQL and asks. */
const agreed = (tab: Tab, title: string, sql: string, ok: string, danger: boolean, note = ""): Promise<boolean> =>
  baton.ui.confirm({ title, text: `${connectionFor(tab).name} · ${tab.database}\n${note}${sql.length > 800 ? `${sql.slice(0, 800)}…` : sql}`, ok, danger });

baton.commands.on("saveRow", async ({ tab: key }, { values }) => {
  const [tab, record] = [tabOf(key), recordOf(key)];
  if (record.saving) return;
  editable(tab);
  Object.assign(record.typed, values);
  const { before, about } = record;
  const table = nameFor(tab);
  const dialect = dialectFor(tab);
  let sql: string;
  if (before) {
    const changes = changesOf(record, before);
    if (!changes.length) return baton.ui.toast(t("Nothing was changed.", "바뀐 값이 없어요."));
    sql = updateSql(dialect, table, changes, keyOfRecord(record, before));
  } else {
    const given = about.columns.flatMap((column, i): [string, Value][] => (canType(record, column, i) && record.typed[`v${i}`] ? [[column.name, record.typed[`v${i}`]]] : []));
    sql = insertSql(dialect, table, given);
  }
  record.saving = true;
  try {
    const title = before ? t(`Change this row of ${tab.name}?`, `${tab.name}의 행을 수정할까요?`) : t(`Add a row to ${tab.name}?`, `${tab.name}에 행을 추가할까요?`);
    if (!(await agreed(tab, title, sql, before ? t("Save", "저장") : t("Add", "추가"), false))) return;
    await changeOne(tab, sql);
    if (before) {
      // So that it can be changed again; the server may have changed other values too, with a trigger.
      records.delete(key);
    } else {
      Object.assign(record, { typed: {}, version: record.version + 1 });
    }
    record.error = null;
    await baton.ui.toast(before ? t("Saved.", "저장했어요.") : t("Added.", "추가했어요."), { tone: "ok" });
    await load(tab);
  } catch (error) {
    record.error = describe(error);
  } finally {
    record.saving = false;
    await refreshRecord(key);
  }
});

/** A cell that was changed in the table itself. Without asking, unless the user wants that: only this value is changed, and only if it is still the same. */
baton.commands.on("editCell", async ({ tab: key }, { edit }) => {
  const tab = tabOf(key);
  const about = editable(tab);
  const again = (): Error => new Error(t("The table was reloaded meanwhile. Edit the cell again.", "그 사이에 테이블을 새로 불러왔어요. 셀을 다시 수정해 주세요."));
  if (!edit) return;
  const [generation, row] = edit.row.split("/").map(Number);
  const [column, before] = [about.columns[edit.column], tab.rows[row]];
  if (generation !== tab.generation || !column || !before || tab.state === "loading") throw again();
  if (!canEditCells(tab, column, edit.column)) throw new Error(t("This value can't be edited here.", "여기서 수정할 수 없는 값이에요."));
  const old = before[edit.column];
  // Long values are shown cut off, and what was typed would replace all of it.
  if (typeof edit.old === "string" && old !== edit.old) throw new Error(t("This value is too long to edit here. Choose Edit… in the menu of the row.", "여기서 수정하기에는 너무 긴 값이에요. 행을 우클릭해서 '수정…'을 눌러 주세요."));
  const after = edit.value === null ? null : typedValue(column, old, edit.value, undefined);
  if (after === old) return refresh(tab);
  const dialect = dialectFor(tab);
  const where = rowKey(tab, about, row);
  const sql = updateSql(dialect, nameFor(tab), [{ column: column.name, before: old, after }], where);
  if (baton.settings.get("confirmCells") && !(await agreed(tab, t(`Change this row of ${tab.name}?`, `${tab.name}의 행을 수정할까요?`), sql, t("Save", "저장"), false))) {
    // The old value comes back.
    return refresh(tab);
  }
  try {
    await changeOne(tab, sql);
  } catch (error) {
    throw new Error(describe(error));
  }
  // The server may have written it another way, or changed more with a trigger.
  const key_ = where.map(([name, value, binary]): KeyPart => [name, name === column.name ? after : value, binary]);
  const list = about.columns.map((one) => dialect.quoteName(one.name)).join(", ");
  const page = await use(tab, (pg) => pg.start(`SELECT ${list} FROM ${nameFor(tab)} WHERE ${keyCondition(dialect, key_)}`, 2)).catch(() => null);
  if (generation !== tab.generation || !tab.rows[row]) return;
  const now = page?.rows.length === 1 ? page.rows[0] : before.map((value, i) => (i === edit.column ? after : value));
  // A new list: a row of the old one may be open in its own tab.
  tab.rows = tab.rows.with(row, now);
  await refresh(tab);
});

async function remove(tab: Tab, about: Structure, key: KeyPart[], values: Value[]): Promise<boolean> {
  const cascades = about.incoming.filter((one) => one.cascades).map((one) => one.table?.name);
  const note = cascades.length ? `${t(`Rows of ${cascades.join(", ")} that refer to it are deleted too.`, `이 행을 참조하는 ${cascades.join(", ")}의 행도 함께 지워져요.`)}\n` : "";
  // SQLite gives the `rowid` of a deleted row to the next one, so the row is also told by its values.
  const before = about.columns.some((one) => one.implicit)
    ? about.columns.flatMap((one, i): [string, Value][] => (one.implicit || one.binary || (values[i]?.length ?? 0) > 1_000 ? [] : [[one.name, values[i]]])).slice(0, 20)
    : [];
  const sql = deleteSql(dialectFor(tab), nameFor(tab), key, before);
  if (!(await agreed(tab, t(`Delete this row of ${tab.name}?`, `${tab.name}의 행을 삭제할까요?`), sql, t("Delete", "삭제"), true, note))) return false;
  await changeOne(tab, sql);
  await baton.ui.toast(t("Deleted.", "삭제했어요."), { tone: "ok" });
  await load(tab);
  return true;
}

baton.commands.on("deleteRow", async ({ tab: key, row }) => {
  const tab = tabOf(key);
  const about = editable(tab);
  await remove(tab, about, rowKey(tab, about, row), tab.rows[row]);
});

baton.commands.on("deleteRecord", async ({ tab: key }) => {
  const [tab, record] = [tabOf(key), recordOf(key)];
  if (!record.before || record.saving) return;
  record.saving = true;
  try {
    if (await remove(tab, editable(tab), keyOfRecord(record, record.before), record.before)) records.delete(key);
  } catch (error) {
    record.error = describe(error);
  } finally {
    record.saving = false;
    await refreshRecord(key);
  }
});
