// The side bar: connections with their tables, saved queries and history.

import { dialectOf, tableName } from "./dialect.ts";
import { type Client, DbError, PasswordNeeded } from "./driver.ts";
import { t } from "./i18n.ts";
import { type Database, readColumns, readDatabase, type Relation } from "./schema.ts";
import { closeSessions, Session, secretName } from "./sessions.ts";
import { type Connection, connections, history, newId, ready, save, saved } from "./store.ts";

interface Tree {
  database: string;
  loading: boolean;
  data: Database | null;
  error: string | null;
}

/** By connection; only those that the user opened. */
const trees = new Map<string, Tree>();

/** What was read of each database, by `connection/database`; for completions. */
const known = new Map<string, Database>();
const reading = new Set<string>();

export const databaseOf = (connection: string, database: string): Database | undefined => known.get(`${connection}/${database}`);

/** Reads the tables again after they may have changed, or for the first time. Asks the user nothing and fails silently. */
export async function readAgain(id: string, database: string, force: boolean): Promise<void> {
  const key = `${id}/${database}`;
  const connection = connectionOf(id);
  if (!connection || reading.has(key) || (known.has(key) && !force)) return;
  reading.add(key);
  const session = new Session(id);
  try {
    const data = await readDatabase(await session.open(connection, database));
    known.set(key, data);
    const tree = trees.get(id);
    if (tree?.database === database && !tree.loading) {
      Object.assign(tree, { data, error: null });
      await refreshTree();
    }
  } catch (error) {
    console.warn(errorText(error));
  } finally {
    session.close();
    reading.delete(key);
  }
}

export const refreshTree = (): Promise<void> => baton.views.refresh("connections");
export const connectionOf = (id: string): Connection | undefined => connections.find((one) => one.id === id);

function need(id: string): Connection {
  const connection = connectionOf(id);
  if (!connection) throw new Error(t("That connection was deleted.", "삭제한 연결이에요."));
  return connection;
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const askPassword = (connection: Connection): Promise<boolean> =>
  baton.secrets.ask({
    name: secretName(connection.id),
    title: t(`Password of ${connection.user} on ${connection.host}`, `${connection.host}의 ${connection.user} 비밀번호`),
  });

/** Runs `work`; if the server wants a password that isn't there, asks for it and tries once more. */
export async function withPassword<T>(connection: Connection, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof PasswordNeeded) || !(await askPassword(connection))) throw error;
    return work();
  }
}

/** Uses a connection of its own for a moment, so that the tree takes no socket. */
async function briefly<T>(connection: Connection, database: string, work: (pg: Client) => Promise<T>): Promise<T> {
  const session = new Session(connection.id);
  try {
    return await withPassword(connection, async () => work(await session.open(connection, database)));
  } finally {
    session.close();
  }
}

async function load(id: string, database?: string): Promise<void> {
  const connection = need(id);
  const old = trees.get(id);
  if (old?.loading) return;
  const name = database ?? old?.database ?? connection.database;
  const tree: Tree = { database: name, loading: true, data: old?.database === name ? old.data : null, error: null };
  trees.set(id, tree);
  await refreshTree();
  try {
    tree.data = await briefly(connection, name, readDatabase);
    known.set(`${id}/${name}`, tree.data);
  } catch (error) {
    tree.error = errorText(error);
    if (error instanceof DbError && error.authFailed) tree.error = t("Wrong user or password.", "사용자 이름이나 비밀번호가 틀렸어요.");
  }
  tree.loading = false;
  await refreshTree();
}

/** The words that tables are searched for, or empty. */
let search = "";

/** Tables with all words in their name or, if they are few, in one of their columns. */
function matches(relation: Relation, schema: string): string | null {
  const words = search.toLowerCase().split(/\s+/);
  const has = (text: string): boolean => words.every((word) => text.toLowerCase().includes(word));
  if (has(`${schema}.${relation.name}`)) return "";
  return relation.columns?.find((column) => has(column.name))?.name ?? null;
}

const count = (rows: number): string => {
  if (rows < 0) return "";
  if (rows < 1_000) return `~${rows}`;
  if (rows < 1_000_000) return `~${Math.round(rows / 100) / 10}K`;
  return `~${Math.round(rows / 100_000) / 10}M`;
};

function foundRows(connection: Connection, tree: Tree, data: Database): Row[] {
  const byName: Row[] = [];
  const byColumn: Row[] = [];
  for (const schema of data.schemas) {
    for (const relation of schema.relations) {
      const column = matches(relation, schema.name);
      if (column === null) continue;
      const row = relationRow(connection, tree, schema.name, relation);
      // Ids of their own, so that what is open in the tree stays as it is.
      const children = row.children?.map((child) => ({ ...child, id: `find/${child.id}` }));
      (column ? byColumn : byName).push({ ...row, id: `find/${row.id}`, subtitle: column ? `${schema.name} · ${column}` : schema.name, children });
    }
  }
  const all = [...byName, ...byColumn];
  return all.length ? all : [{ id: `${connection.id}/nothing`, title: t("No table fits.", "맞는 테이블이 없어요."), tone: "muted" }];
}

function relationRow(connection: Connection, tree: Tree, schema: string, relation: Relation): Row {
  const at = { connection: connection.id, database: tree.database, schema, name: relation.name };
  const isView = relation.kind === "v" || relation.kind === "m";
  return {
    id: `${connection.id}/${tree.database}/${relation.oid}`,
    icon: isView ? "eye" : "rows-2",
    title: relation.name,
    detail: isView ? undefined : count(relation.rows),
    tooltip: isView ? t("View", "뷰") : t("Table", "테이블"),
    command: { command: "openTable", args: at },
    menu: [
      { label: t("Show rows", "데이터 보기"), command: "openTable", args: at },
      { label: t("Show the structure", "구조 보기"), command: "openTable", args: { ...at, structure: true } },
      { label: t("Write a SELECT", "SELECT 쿼리 작성"), command: "writeSelect", args: at },
      ...(relation.columns ? [] : [{ label: t("Load columns", "컬럼 불러오기"), command: "loadColumns", args: { ...at, oid: relation.oid } }]),
    ],
    collapsed: true,
    children: relation.columns?.map((column) => ({
      id: `${connection.id}/${tree.database}/${relation.oid}/${column.name}`,
      icon: column.primary ? "star" : "dash",
      title: column.name,
      subtitle: column.type,
      detail: column.notNull ? undefined : "null",
      tone: "muted",
      tooltip: column.primary ? t("Primary key", "기본 키") : undefined,
    })),
  };
}

function connectionRow(connection: Connection): Row {
  const tree = trees.get(connection.id);
  const args = { id: connection.id };
  const children: Row[] = [];
  if (tree?.error) {
    children.push({ id: `${connection.id}/error`, icon: "circle-alert", title: tree.error, tone: "danger", tooltip: tree.error });
    children.push(
      connection.kind === "sqlite"
        ? { id: `${connection.id}/file`, icon: "folder-open", title: t("Choose the file again…", "파일 다시 고르기…"), command: { command: "editConnection", args } }
        : { id: `${connection.id}/password`, icon: "lock", title: t("Change the password…", "비밀번호 바꾸기…"), command: { command: "password", args } },
    );
    children.push({ id: `${connection.id}/retry`, icon: "refresh-cw", title: t("Try again", "다시 시도"), command: { command: "connect", args } });
  } else if (tree?.data && search) {
    children.push(...foundRows(connection, tree, tree.data));
  } else if (tree?.data) {
    for (const schema of tree.data.schemas) {
      children.push({
        id: `${connection.id}/${tree.database}/${schema.name}`,
        icon: "folder",
        title: schema.name,
        detail: String(schema.relations.length),
        collapsed: schema.name !== tree.data.home,
        children: schema.relations.map((relation) => relationRow(connection, tree, schema.name, relation)),
      });
    }
    if (tree.data.cut) {
      children.push({ id: `${connection.id}/cut`, title: t("There are more tables than can be shown.", "테이블이 너무 많아 일부만 보여요."), tone: "warn" });
    }
    if (tree.data.others.length) {
      children.push({
        id: `${connection.id}/others`,
        icon: "layers",
        title: t("Other databases", "다른 데이터베이스"),
        detail: String(tree.data.others.length),
        tone: "muted",
        collapsed: true,
        children: tree.data.others.map((name) => ({
          id: `${connection.id}/others/${name}`,
          icon: "hard-drive",
          title: name,
          command: { command: "connect", args: { ...args, database: name } },
        })),
      });
    }
  } else if (tree?.loading) {
    children.push({ id: `${connection.id}/loading`, icon: "loader", title: t("Reading the tables…", "테이블을 읽는 중…"), tone: "muted" });
  }
  return {
    id: connection.id,
    icon: "hard-drive",
    title: connection.name,
    subtitle: tree?.database ?? connection.database,
    detail: tree?.loading ? "…" : connection.readOnly ? t("read-only", "읽기 전용") : undefined,
    tone: tree?.error ? "danger" : tree?.data ? "ok" : "normal",
    tooltip: `${connection.file?.name ?? `${connection.user}@${connection.host}:${connection.port}`}${tree?.data ? ` · ${tree.data.version}` : ` · ${dialectOf(connection).label}`}`,
    // Once connected, a click opens and closes its rows.
    command: tree ? undefined : { command: "connect", args },
    actions: [
      { icon: "square-terminal", label: t("New query", "새 쿼리"), command: "newQuery", args },
      { icon: "refresh-cw", label: t("Reload the tables", "테이블 새로고침"), command: "connect", args },
    ],
    menu: [
      { label: t("New query", "새 쿼리"), command: "newQuery", args },
      ...(tree ? [{ label: t("Disconnect", "연결 끊기"), command: "disconnect", args }] : []),
      { label: t("Edit…", "수정…"), command: "editConnection", args },
      { label: t("Duplicate", "복제"), command: "duplicateConnection", args },
      ...(connection.kind === "sqlite" ? [] : [{ label: t("Change the password…", "비밀번호 바꾸기…"), command: "password", args }]),
      { label: t("Delete…", "삭제…"), command: "deleteConnection", args, danger: true },
    ],
    children: children.length ? children : undefined,
  };
}

const oneLine = (sql: string): string => sql.replace(/\s+/g, " ").trim().slice(0, 200);

function ago(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 1) return t("now", "방금");
  if (minutes < 60) return t(`${minutes}m`, `${minutes}분 전`);
  if (minutes < 60 * 24) return t(`${Math.floor(minutes / 60)}h`, `${Math.floor(minutes / 60)}시간 전`);
  return t(`${Math.floor(minutes / 1440)}d`, `${Math.floor(minutes / 1440)}일 전`);
}

baton.views.provide("connections", async () => {
  await ready;
  if (!connections.length) {
    return {
      body: {
        type: "message",
        text: t("Connect to a PostgreSQL, MySQL or SQLite database.", "PostgreSQL, MySQL, SQLite 데이터베이스에 연결해 보세요."),
        button: { label: t("Add a connection", "연결 추가"), command: "addConnection" },
      },
    };
  }
  return {
    toolbar: [
      { icon: "search", label: t("Find a table…", "테이블 찾기…"), command: "findTable" },
      { icon: "plus", label: t("Add a connection", "연결 추가"), command: "addConnection" },
    ],
    banner: search ? { text: t(`Tables with “${search}”`, `“${search}” 테이블`), button: { label: t("Show all", "모두 보기"), command: "clearSearch" } } : undefined,
    body: {
      type: "list",
      sections: [
        { id: "connections", title: t("Connections", "연결"), rows: connections.map(connectionRow) },
        {
          id: "saved",
          title: t("Saved queries", "저장한 쿼리"),
          rows: saved.map((query) => ({
            id: query.id,
            icon: "star",
            title: query.name,
            subtitle: connectionOf(query.connection)?.name,
            tooltip: query.sql.slice(0, 500),
            command: { command: "openSaved", args: { id: query.id } },
            menu: [
              { label: t("Rename…", "이름 바꾸기…"), command: "renameSaved", args: { id: query.id } },
              { label: t("Delete…", "삭제…"), command: "deleteSaved", args: { id: query.id }, danger: true },
            ],
          })),
        },
        {
          id: "history",
          title: t("History", "실행 기록"),
          collapsed: true,
          rows: history.map((entry) => ({
            id: entry.id,
            icon: entry.ok ? "clock" : "circle-x",
            tone: entry.ok ? "normal" : "danger",
            title: oneLine(entry.sql),
            detail: ago(entry.time),
            tooltip: `${connectionOf(entry.connection)?.name ?? "?"} · ${entry.database} · ${entry.ms} ms`,
            command: { command: "openHistory", args: { id: entry.id } },
            menu: [{ label: t("Clear the history…", "기록 모두 지우기…"), command: "clearHistory", danger: true }],
          })),
        },
      ],
    },
  };
});

baton.commands.on("findTable", async () => {
  await ready;
  if (![...trees.values()].some((tree) => tree.data)) {
    return baton.ui.toast(t("Connect to a database in the side bar first.", "사이드바에서 데이터베이스에 먼저 연결해 주세요."), { tone: "warn" });
  }
  const typed = await baton.ui.input({ title: t("Find a table or column", "테이블이나 컬럼 찾기"), value: search });
  if (typed === null) return;
  search = typed.trim();
  await refreshTree();
});

baton.commands.on("clearSearch", async () => {
  search = "";
  await refreshTree();
});

baton.commands.on("connect", ({ id, database }) => load(id, database));

baton.commands.on("disconnect", async ({ id }) => {
  trees.delete(id);
  closeSessions(id);
  await refreshTree();
});

baton.commands.on("password", async ({ id }) => {
  if (!(await askPassword(need(id)))) return;
  closeSessions(id);
  await load(id);
});

baton.commands.on("loadColumns", async ({ connection, database, oid }) => {
  const columns = await briefly(need(connection), database, (pg) => readColumns(pg, oid));
  for (const schema of trees.get(connection)?.data?.schemas ?? []) {
    const relation = schema.relations.find((one) => one.oid === oid);
    if (relation) relation.columns = columns;
  }
  await refreshTree();
});

baton.commands.on("duplicateConnection", async ({ id }) => {
  const connection = need(id);
  connections.push({ ...connection, id: newId(), name: t(`${connection.name} copy`, `${connection.name} 사본`) });
  await save("connections");
  await refreshTree();
});

baton.commands.on("deleteConnection", async ({ id }) => {
  const connection = need(id);
  const sure = await baton.ui.confirm({
    title: t(`Delete the connection ${connection.name}?`, `${connection.name} 연결을 삭제할까요?`),
    text:
      connection.kind === "sqlite"
        ? t("The file itself stays.", "파일은 그대로 남아요.")
        : t("Its password is deleted too. The database is not changed.", "비밀번호도 함께 지워요. 데이터베이스는 바뀌지 않아요."),
    ok: t("Delete", "삭제"),
    danger: true,
  });
  if (!sure) return;
  forget(id);
  connections.splice(connections.indexOf(connection), 1);
  await save("connections");
  await baton.secrets.delete(secretName(id));
  await refreshTree();
});

/** After an edit, what is open belongs to the old settings. */
export function forget(id: string): void {
  trees.delete(id);
  for (const key of known.keys()) if (key.startsWith(`${id}/`)) known.delete(key);
  closeSessions(id);
}

export function selectOf(connection: string, schema: string, name: string): string {
  const dialect = dialectOf(connectionOf(connection) ?? {});
  const relation = trees
    .get(connection)
    ?.data?.schemas.find((one) => one.name === schema)
    ?.relations.find((one) => one.name === name);
  const columns = relation?.columns?.length ? relation.columns.map((one) => `  ${dialect.quoteName(one.name)}`).join(",\n") : "  *";
  return `SELECT\n${columns}\nFROM ${tableName(dialect, schema, name)}\nLIMIT 100;\n`;
}
