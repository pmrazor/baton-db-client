// The tab where a connection is added or edited.

import { dialectOf, dialects } from "./dialect.ts";
import { DbError, type Kind } from "./driver.ts";
import { t } from "./i18n.ts";
import { connect, isExposed, isLocal, secretName } from "./sessions.ts";
import { type Connection, connections, newId, ready, save } from "./store.ts";
import { askPassword, connectionOf, errorText, forget, refreshTree, withPassword } from "./tree.ts";

interface Form {
  draft: Connection;
  version: number;
  testing: boolean;
  banner?: Banner;
}

const forms = new Map<string, Form>();

const empty = (id: string): Connection => ({
  id,
  kind: "postgres",
  name: "",
  host: "localhost",
  port: 5432,
  user: "postgres",
  database: "postgres",
  tls: "auto",
  ca: "",
  servername: "",
  readOnly: false,
});

function formOf(id: string): Form {
  let form = forms.get(id);
  if (!form) {
    form = { draft: { ...(connectionOf(id) ?? empty(id)) }, version: 0, testing: false };
    forms.set(id, form);
  }
  return form;
}

const open = (id: string): Promise<void> =>
  baton.views.open({ view: "connection", key: id, title: t("Connection", "연결"), params: { id } });

baton.commands.on("addConnection", () => open(newId()));
baton.commands.on("editConnection", async ({ id }) => {
  forms.delete(id);
  await open(id);
  await baton.views.refresh("connection", id);
});

/** The tab was closed. A password for a connection that was never saved is of no use. */
export async function closeForm(id: string): Promise<void> {
  forms.delete(id);
  if (!connectionOf(id)) await baton.secrets.delete(secretName(id));
}

baton.views.provide("connection", async ({ key }) => {
  await ready;
  const { draft, version, testing, banner } = formOf(key);
  const args = { id: key };
  const dialect = dialectOf(draft);
  const mysql = dialect.kind === "mysql";
  const kinds: Field = {
    type: "select",
    id: "kind",
    label: t("Database", "데이터베이스 종류"),
    value: dialect.kind,
    options: [
      { value: "postgres", label: "PostgreSQL" },
      { value: "mysql", label: "MySQL · MariaDB" },
      { value: "sqlite", label: "SQLite" },
    ],
    change: { command: "connectionKind", args },
  };
  if (dialect.kind === "sqlite") {
    return {
      title: connectionOf(key)?.name ?? t("New connection", "새 연결"),
      version,
      banner: testing ? { text: t("Opening…", "여는 중…") } : banner,
      body: {
        type: "form",
        fields: [
          kinds,
          { type: "text", id: "name", label: t("Name", "이름"), value: draft.name, placeholder: draft.file?.name ?? t("My database", "내 데이터베이스") },
          { type: "check", id: "readOnly", label: t("Read-only: the file is never changed", "읽기 전용: 파일을 절대 바꾸지 않아요"), value: draft.readOnly },
          draft.file
            ? { type: "note", text: t(`File: ${draft.file.name}`, `파일: ${draft.file.name}`) }
            : { type: "note", text: t("Choose a SQLite file (.db, .sqlite, …) or make a new one.", "SQLite 파일(.db, .sqlite 등)을 고르거나 새로 만드세요."), tone: "muted" },
        ],
        buttons: [
          { label: t("Save", "저장"), command: "saveConnection", args, primary: draft.file !== undefined },
          { label: t("Choose a file…", "파일 고르기…"), command: "pickFile", args, primary: draft.file === undefined },
          { label: t("New file…", "새 파일 만들기…"), command: "pickFile", args: { id: key, create: true } },
          { label: t("Test", "연결 테스트"), command: "testConnection", args },
        ],
        submit: { command: "saveConnection", args },
      },
    };
  }
  return {
    title: connectionOf(key)?.name ?? t("New connection", "새 연결"),
    version,
    banner: testing ? { text: t("Connecting…", "연결하는 중…") } : banner,
    body: {
      type: "form",
      fields: [
        kinds,
        {
          type: "text",
          id: "url",
          label: t("Paste an address to fill in the rest (optional)", "주소를 붙여 넣어 한 번에 채우기 (선택)"),
          placeholder: mysql ? "mysql://user:password@host:3306/database" : "postgresql://user:password@host:5432/database",
        },
        { type: "text", id: "name", label: t("Name", "이름"), value: draft.name, placeholder: t("My database", "내 데이터베이스") },
        {
          type: "row",
          fields: [
            { type: "text", id: "host", label: t("Host", "호스트"), value: draft.host },
            { type: "text", id: "port", label: t("Port", "포트"), value: String(draft.port), small: true },
          ],
        },
        {
          type: "row",
          fields: [
            { type: "text", id: "user", label: t("User", "사용자"), value: draft.user },
            { type: "text", id: "database", label: mysql ? t("Database (optional)", "데이터베이스 (선택)") : t("Database", "데이터베이스"), value: draft.database },
          ],
        },
        { type: "check", id: "readOnly", label: t("Read-only: the server refuses all changes", "읽기 전용: 서버가 모든 변경을 거절해요"), value: draft.readOnly },
        {
          type: "select",
          id: "tls",
          label: t("Encryption (TLS)", "암호화 (TLS)"),
          value: draft.tls,
          options: [
            { value: "auto", label: t("Automatic: always, except on this computer", "자동: 이 컴퓨터의 서버만 빼고 항상") },
            { value: "on", label: t("Always", "항상") },
            { value: "noverify", label: t("Always, without checking the certificate (self-signed)", "항상, 인증서 확인 없이 (자체 서명 인증서)") },
            { value: "off", label: t("Off", "끄기") },
          ],
        },
        {
          type: "text",
          id: "ca",
          label: t("CA certificate (PEM), if the server's isn't from a public authority", "CA 인증서 (PEM). 공개 인증 기관의 인증서가 아닌 서버에만 필요해요"),
          value: draft.ca,
          placeholder: "-----BEGIN CERTIFICATE-----",
          multiline: true,
        },
        { type: "text", id: "servername", label: t("Name in the certificate, if it isn't the host", "인증서에 적힌 이름. 호스트와 다를 때만 적어요"), value: draft.servername },
        { type: "note", text: t("Baton asks for the password in a window of its own and keeps it encrypted.", "비밀번호는 Baton의 창에서 따로 묻고, 암호화해서 보관해요."), tone: "muted" },
      ],
      buttons: [
        { label: t("Save", "저장"), command: "saveConnection", args, primary: true },
        { label: t("Test", "연결 테스트"), command: "testConnection", args },
        { label: t("Password…", "비밀번호…"), command: "formPassword", args },
      ],
      submit: { command: "saveConnection", args },
    },
  };
});

const kindOf = (value: unknown): Kind => (value === "mysql" || value === "sqlite" ? value : "postgres");

function readName(draft: Connection, values: Record<string, any>): void {
  if (typeof values.name === "string") draft.name = values.name.trim();
  if (typeof values.readOnly === "boolean") draft.readOnly = values.readOnly;
}

/** Reads `postgresql://user:password@host:port/database?sslmode=…` or `mysql://…` into the draft; gives the password. */
function readUrl(draft: Connection, text: string): string | null {
  const scheme = /^(postgres(?:ql)?|mysql|mariadb):\/\//i.exec(text.trim())?.[1].toLowerCase();
  const url = scheme ? URL.parse(text.trim().replace(/^[a-z]+:/i, "http:")) : null;
  if (!url?.hostname) {
    throw new Error(t("The address has to look like postgresql://user@host:5432/database or mysql://user@host:3306/database.", "주소는 postgresql://user@host:5432/database나 mysql://user@host:3306/database 모양이어야 해요."));
  }
  draft.kind = scheme!.startsWith("postgres") ? "postgres" : "mysql";
  const dialect = dialectOf(draft);
  // Square brackets of an IPv6 address are not part of the host.
  draft.host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  draft.port = url.port ? Number(url.port) : dialect.port;
  const mode = (url.searchParams.get("sslmode") ?? url.searchParams.get("ssl-mode") ?? url.searchParams.get("ssl") ?? "").toLowerCase();
  if (["disable", "disabled", "false", "0"].includes(mode)) draft.tls = isLocal(draft.host) ? "auto" : "off";
  else if (["require", "required", "prefer", "preferred", "true", "1"].includes(mode)) draft.tls = "noverify";
  else if (mode.startsWith("verify")) draft.tls = "on";
  if (url.username) draft.user = decodeURIComponent(url.username);
  draft.database = decodeURIComponent(url.pathname.slice(1)) || (dialect.needsDatabase ? draft.user : "");
  return url.password ? decodeURIComponent(url.password) : null;
}

/** Takes over what was typed. A password in the address is saved at once and not shown again. */
async function read(form: Form, values: Record<string, any>): Promise<void> {
  const draft = form.draft;
  if (kindOf(values.kind ?? draft.kind) === "sqlite") {
    readName(draft, values);
    if (!draft.file) throw new Error(t("Choose a file first.", "파일을 먼저 골라 주세요."));
    if (!draft.readOnly && !draft.file.write) {
      throw new Error(t("This file was only opened for reading. Choose it again to change it, or turn on read-only.", "읽기만 허용한 파일이에요. 수정하려면 파일을 다시 고르거나 읽기 전용을 켜 주세요."));
    }
    Object.assign(draft, { kind: "sqlite", host: "", port: 0, user: "", tls: "auto", ca: "", servername: "", database: draft.file.name });
    draft.name ||= draft.file.name;
    form.version += 1;
    return;
  }
  const before = draft.host;
  if (typeof values.host === "string") {
    draft.name = values.name.trim();
    draft.host = values.host.trim();
    draft.user = values.user.trim();
    draft.kind = kindOf(values.kind);
    draft.file = undefined;
    draft.database = values.database.trim() || (dialectOf(draft).needsDatabase ? draft.user : "");
    draft.readOnly = values.readOnly;
    draft.tls = values.tls;
    draft.ca = values.ca.trim();
    draft.servername = values.servername.trim();
    draft.port = Number(values.port);
  }
  const password = values.url?.trim() ? readUrl(draft, values.url) : null;
  if (!draft.host || !draft.user) throw new Error(t("Enter the host and the user.", "호스트와 사용자를 적어 주세요."));
  if (!Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65535) throw new Error(t("The port must be between 1 and 65535.", "포트는 1부터 65535까지예요."));
  const shown = draft.database || draft.user;
  draft.name ||= isLocal(draft.host) ? shown : `${shown} · ${draft.host}`;
  form.version += 1;
  // The old server's password must not go to another one.
  if (password !== null) await baton.secrets.set(secretName(draft.id), password);
  else if (draft.host !== before) await baton.secrets.delete(secretName(draft.id)).catch(() => {});
}

/** Shows an error of `work` in the tab. */
async function inForm(id: string, work: (form: Form) => Promise<void>): Promise<void> {
  const form = formOf(id);
  form.banner = undefined;
  try {
    await work(form);
  } catch (error) {
    const wrong = error instanceof DbError && error.authFailed;
    form.banner = {
      text: errorText(error),
      tone: "danger",
      button: wrong ? { label: t("Password…", "비밀번호…"), command: "formPassword", args: { id } } : undefined,
    };
  }
  form.testing = false;
  await baton.views.refresh("connection", id);
}

baton.commands.on("saveConnection", ({ id }, { values }) =>
  inForm(id, async (form) => {
    await read(form, values);
    const at = connections.findIndex((one) => one.id === id);
    const old = connections[at];
    if (isExposed(form.draft) && !(old && isExposed(old) && old.host === form.draft.host)) {
      const sure = await baton.ui.confirm({
        title: t(`Connect to ${form.draft.host} without encryption?`, `${form.draft.host}에 암호화 없이 연결할까요?`),
        text: t("Others on the network can read your SQL and its results.", "같은 네트워크에 있는 사람이 SQL과 조회 결과를 볼 수 있어요."),
        ok: t("Save", "저장"),
        danger: true,
      });
      if (!sure) return;
    }
    if (at >= 0) connections[at] = { ...form.draft };
    else connections.push({ ...form.draft });
    await save("connections");
    forget(id);
    form.banner = { text: t("Saved. Click it in the side bar to connect.", "저장했어요. 사이드바에서 누르면 연결해요."), tone: "ok" };
    await refreshTree();
  }),
);

baton.commands.on("testConnection", ({ id }, { values }) =>
  inForm(id, async (form) => {
    await read(form, values);
    form.testing = true;
    await baton.views.refresh("connection", id);
    const started = Date.now();
    const client = await withPassword(form.draft, () => connect(form.draft, form.draft.database));
    const product = client.product;
    client.close();
    form.banner = { text: t(`Connected to ${product} (${Date.now() - started} ms).`, `${product}에 연결했어요 (${Date.now() - started} ms).`), tone: "ok" };
  }),
);

baton.commands.on("pickFile", ({ id, create = false }, { values }) =>
  inForm(id, async (form) => {
    const { draft } = form;
    readName(draft, values);
    // A new file has to be written at least once.
    const write = create || !draft.readOnly;
    const file = await baton.sqlite.pick({ write, create });
    form.version += 1;
    if (!file) return;
    // The name follows the file until the user gives one.
    if (!draft.name || draft.name === draft.file?.name) draft.name = file.name;
    draft.file = { ...file, write };
    draft.database = file.name;
  }),
);

/** Another kind of database: its port and user, unless they were typed. */
baton.commands.on("connectionKind", async ({ id }, { values }) => {
  const form = formOf(id);
  const kind = kindOf(values.kind);
  const [before, after] = [dialectOf(form.draft), dialects[kind]];
  if (before === after) return;
  const typed = { ...form.draft, ...values, port: Number(values.port) };
  form.draft = {
    ...form.draft,
    name: values.name ?? form.draft.name,
    host: values.host ?? (form.draft.host || "localhost"),
    tls: values.tls ?? form.draft.tls,
    ca: values.ca ?? form.draft.ca,
    servername: values.servername ?? form.draft.servername,
    readOnly: values.readOnly ?? form.draft.readOnly,
    kind,
    port: typed.port === before.port || !Number.isInteger(typed.port) ? after.port : typed.port,
    user: typed.user === before.user ? after.user : typed.user,
    // A SQLite file isn't a database elsewhere.
    database: typed.database === before.user || typed.database === "postgres" || before.kind === "sqlite" ? (after.needsDatabase ? after.user : "") : typed.database,
  };
  form.version += 1;
  await baton.views.refresh("connection", id);
});

baton.commands.on("formPassword", ({ id }, { values }) =>
  inForm(id, async (form) => {
    await read(form, values);
    if (await askPassword(form.draft)) form.banner = { text: t("The password is saved.", "비밀번호를 저장했어요."), tone: "ok" };
  }),
);
