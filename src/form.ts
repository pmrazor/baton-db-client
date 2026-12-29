// The tab where a connection is added or edited.

import { t } from "./i18n.ts";
import { Pg, PgError } from "./pg.ts";
import { connectOptions, isExposed, isLocal, secretName } from "./sessions.ts";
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
  return {
    title: connectionOf(key)?.name ?? t("New connection", "새 연결"),
    version,
    banner: testing ? { text: t("Connecting…", "연결하는 중…") } : banner,
    body: {
      type: "form",
      fields: [
        { type: "text", id: "url", label: t("Paste an address to fill in the rest (optional)", "주소를 붙여 넣어 한 번에 채우기 (선택)"), placeholder: "postgresql://user:password@host:5432/database" },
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
            { type: "text", id: "database", label: t("Database", "데이터베이스"), value: draft.database },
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

/** Reads `postgresql://user:password@host:port/database?sslmode=…` into the draft; gives the password. */
function readUrl(draft: Connection, text: string): string | null {
  const url = /^postgres(ql)?:\/\//i.test(text.trim()) ? URL.parse(text.trim()) : null;
  if (!url?.hostname) throw new Error(t("The address has to look like postgresql://user@host:5432/database.", "주소는 postgresql://user@host:5432/database 모양이어야 해요."));
  draft.host = url.hostname;
  draft.port = url.port ? Number(url.port) : 5432;
  if (url.searchParams.get("sslmode") === "disable") draft.tls = isLocal(draft.host) ? "auto" : "off";
  if (url.username) draft.user = decodeURIComponent(url.username);
  draft.database = decodeURIComponent(url.pathname.slice(1)) || draft.user;
  return url.password ? decodeURIComponent(url.password) : null;
}

/** Takes over what was typed. A password in the address is saved at once and not shown again. */
async function read(form: Form, values: Record<string, any>): Promise<void> {
  const draft = form.draft;
  const before = draft.host;
  if (typeof values.host === "string") {
    draft.name = values.name.trim();
    draft.host = values.host.trim();
    draft.user = values.user.trim();
    draft.database = values.database.trim() || draft.user;
    draft.readOnly = values.readOnly;
    draft.tls = values.tls;
    draft.ca = values.ca.trim();
    draft.servername = values.servername.trim();
    draft.port = Number(values.port);
  }
  const password = values.url?.trim() ? readUrl(draft, values.url) : null;
  if (!draft.host || !draft.user) throw new Error(t("Enter the host and the user.", "호스트와 사용자를 적어 주세요."));
  if (!Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65535) throw new Error(t("The port must be between 1 and 65535.", "포트는 1부터 65535까지예요."));
  draft.name ||= isLocal(draft.host) ? draft.database : `${draft.database} · ${draft.host}`;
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
    const wrong = error instanceof PgError && error.code === "28P01";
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
    const pg = await withPassword(form.draft, () => Pg.connect(connectOptions(form.draft, form.draft.database)));
    const version = pg.parameters.server_version ?? "?";
    pg.close();
    form.banner = { text: t(`Connected to PostgreSQL ${version} (${Date.now() - started} ms).`, `PostgreSQL ${version}에 연결했어요 (${Date.now() - started} ms).`), tone: "ok" };
  }),
);

baton.commands.on("formPassword", ({ id }, { values }) =>
  inForm(id, async (form) => {
    await read(form, values);
    if (await askPassword(form.draft)) form.banner = { text: t("The password is saved.", "비밀번호를 저장했어요."), tone: "ok" };
  }),
);
