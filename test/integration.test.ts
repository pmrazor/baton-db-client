// The built extension in Baton's helper process, against a real PostgreSQL server that is made for the test.
// BATON_EXT_HOST: the path of baton-ext-host. PG_BIN: a folder with initdb and postgres.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { Baton } from "./baton.ts";

const { BATON_EXT_HOST: host, PG_BIN: bin } = process.env;
if (!host || !bin) throw new Error("Set BATON_EXT_HOST and PG_BIN");

// Its own port, so that parts of these tests can run at the same time (`--test-name-pattern`).
const PORT = await new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, "localhost", () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "db-client-"));
const data = path.join(dir, "data");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let server: ReturnType<typeof spawn>;
let baton: Baton;
let ca = "";

const profile = (id: string, more: object = {}) => ({
  id, name: id, host: "localhost", port: PORT, user: "postgres", database: "postgres", tls: "auto", ca: "", servername: "", readOnly: false, ...more,
});

async function until<T>(get: () => Promise<T | false | undefined | null>, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await get();
    if (value) return value;
    assert.equal(baton.stopped, null);
    await sleep(25);
  }
  throw new Error(`waited too long for ${what}`);
}

const query = (key: string) => {
  const { params } = baton.opened.find((one) => one.view === "query" && one.key === key);
  return baton.view("query", key, params);
};
const results = (page: any) => page.body.second;
const isRunning = (page: any) => page.toolbar[0].command === "stop";
const settled = (key: string) => until(async () => {
  const page = await query(key);
  return !isRunning(page) && page;
}, "the query");

async function openQuery(id: string): Promise<string> {
  await baton.command("newQuery", { id });
  return baton.opened.at(-1).key;
}
async function run(key: string, sql: string): Promise<any> {
  await baton.command("run", { tab: key }, { sql });
  return settled(key);
}
const cells = (page: any) => results(page).rows.map((row: any) => row.cells);

before(async () => {
  const pw = path.join(dir, "pw");
  fs.writeFileSync(pw, "s3cret pässword");
  execFileSync(path.join(bin, "initdb"), ["-D", data, "-U", "postgres", "--pwfile", pw, "--auth", "scram-sha-256", "-E", "UTF8", "--no-locale"], { stdio: "ignore" });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", path.join(data, "server.key"), "-out", path.join(data, "server.crt")], { stdio: "ignore" });
  fs.chmodSync(path.join(data, "server.key"), 0o600);
  ca = fs.readFileSync(path.join(data, "server.crt"), "utf8");
  fs.writeFileSync(path.join(data, "pg_hba.conf"), [
    "host all md5user all md5", "host all plain all password", "hostssl all onlytls all scram-sha-256", "host all onlytls all reject", "host all all all scram-sha-256",
  ].join("\n"));
  server = spawn(path.join(bin, "postgres"), ["-D", data, "-p", String(PORT), "-c", "ssl=on", "-c", "unix_socket_directories=", "-c", "listen_addresses=localhost"], { stdio: ["ignore", "ignore", process.env.PG_LOG ? "inherit" : "ignore"] });

  baton = new Baton(host, fs.readFileSync(new URL("../extension/main.js", import.meta.url), "utf8"));
  baton.storage.set("connections", [
    profile("main"), profile("ro", { readOnly: true }), profile("md5", { user: "md5user" }), profile("plain", { user: "plain" }),
    profile("tls", { user: "onlytls", tls: "on", ca }), profile("notls", { user: "onlytls" }), profile("badca", { tls: "on" }), profile("nopw"), profile("wrong"),
  ]);
  for (const id of ["main", "ro", "tls", "notls", "badca", "md5", "plain"]) baton.secrets.set(`password-${id}`, "s3cret pässword");
  baton.secrets.set("password-wrong", "nope");
  baton.start();
  await sleep(1500);

  const key = await openQuery("main");
  const page = await run(key, `
    set password_encryption = 'md5'; create role md5user login password 's3cret pässword';
    set password_encryption = 'scram-sha-256'; create role plain login password 's3cret pässword'; create role onlytls login password 's3cret pässword';
    create database other;
    create table people (id serial primary key, name text not null, "Weird ""col" jsonb, big bigint, amount numeric(30,10), at timestamptz, ok boolean, tags text[], raw bytea);
    insert into people (name, "Weird ""col", big, amount, at, ok, tags, raw) values
      ('김바톤 🎉', '{"a": [1, 2], "b": 12345678901234567890}', 9007199254740993, 1.50, '2026-01-02 03:04:05+00', true, '{a,"b c"}', '\\x00ff'), ('b', null, 1, 2, null, false, null, null);
    create view grown as select * from people where ok;
    create schema "My Schema"; create table "My Schema"."T;1" (a int);
  `);
  assert.equal(results(page).type, "split", JSON.stringify(page));
});

after(() => {
  baton?.end();
  server?.kill("SIGINT");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("shows values of all types", async () => {
  const key = await openQuery("main");
  const page = await run(key, "select * from people order by id");
  assert.deepEqual(cells(page), [
    [1, "김바톤 🎉", '{"a": [1, 2], "b": 12345678901234567890}', "9007199254740993", "1.5000000000", "2026-01-02 03:04:05+00", true, '{a,"b c"}', "\\x00ff"],
    [2, "b", null, 1, "2.0000000000", null, false, null, null],
  ].map((row, i) => (row[5] = i ? null : cells(page)[0][5], row)));
  assert.match(page.banner.text, /main · postgres · 2 rows/);

  await baton.command("openRow", { tab: key, row: 0 });
  await baton.command("pickColumn", { tab: key, column: 2 });
  const row = await baton.view("row", key);
  assert.equal(row.body.first.rows.length, 9);
  assert.match(row.body.second.text, /12345678901234567890/, "a big number stays as it is");
});

test("loads pages without running again", async () => {
  const key = await openQuery("main");
  await run(key, "create sequence s");
  let page = await run(key, "select g, nextval('s') from generate_series(1, 1234) g");
  assert.equal(results(page).rows.length, 500);
  assert.match(page.banner.text, /500\+ rows/);
  await baton.command("more", { tab: key });
  await baton.command("more", { tab: key });
  page = await query(key);
  assert.equal(results(page).rows.length, 1234);
  assert.deepEqual(results(page).rows.at(-1).cells, [1234, 1234]);
  assert.equal(results(page).more, undefined);
  // A new query while rows are left.
  await run(key, "select generate_series(1, 5000)");
  assert.deepEqual(cells(await run(key, "select 1 as one")), [[1]]);
});

test("saves all changes of a long RETURNING", async () => {
  const key = await openQuery("main");
  const page = await run(key, "create table many (a int); insert into many select generate_series(1, 3000) returning a");
  assert.match(page.banner.text, /500\+ rows.*rest was not loaded/);
  assert.deepEqual(cells(await run(await openQuery("main"), "select count(*) from many")), [[3000]]);
});

test("shows errors where they are", async () => {
  const key = await openQuery("main");
  const page = await run(key, "select 1;\nselect '🎉',\n  nope from people; select 3");
  assert.equal(results(page).first.rows.length, 2, "what follows an error doesn't run");
  const { text } = results(page).second;
  assert.match(text, /ERROR 42703: column "nope" does not exist/);
  assert.ok(text.includes("LINE 3:   nope from people; select 3\n          ^"), text);
  assert.deepEqual(cells(await run(key, "select 2")), [[2]]);
});

test("keeps a transaction in its tab", async () => {
  const [a, b] = [await openQuery("main"), await openQuery("main")];
  await run(a, "create table tx (a int)");
  let page = await run(a, "begin; insert into tx values (1)");
  assert.deepEqual(page.toolbar.map((one: any) => one.command), ["run", "run", "saveQuery", "exportResult", "endTransaction", "endTransaction"]);
  assert.deepEqual(cells(await run(b, "select count(*) from tx")), [[0]]);
  await baton.command("endTransaction", { tab: a, sql: "COMMIT" });
  assert.deepEqual(cells(await run(b, "select count(*) from tx")), [[1]]);
  page = await run(a, "begin; select 1/0");
  assert.equal(page.banner.tone, "danger");
  await baton.command("endTransaction", { tab: a, sql: "ROLLBACK" });
  assert.equal((await query(a)).toolbar.length, 4, "no Commit and Roll back");
  // An error that only comes when the statement is saved.
  await run(a, "create table late (a int unique deferrable initially deferred); insert into late values (1)");
  page = await run(a, "insert into late values (1)");
  assert.match(results(page).text, /23505/);
});

test("newer Baton: closes the connection with the tab", async () => {
  const watch = await openQuery("main");
  const count = async (sql: string) => cells(await run(watch, `select count(*) from pg_stat_activity where query like '%${sql}%' and pid <> pg_backend_pid()`))[0][0];
  const [a, b] = [await openQuery("main"), await openQuery("main")];
  await run(a, "create table closed (a int); begin; insert into closed values (1); select 'tab_a'");
  await baton.command("run", { tab: b }, { sql: "select pg_sleep(30), 'tab_b'" });
  await sleep(300);
  assert.equal(await count("tab_a"), 1);
  assert.equal(await count("tab_b"), 1);
  baton.closeTab("query", a);
  baton.closeTab("query", b);
  await until(async () => (await count("tab_a")) === 0 && (await count("tab_b")) === 0, "both to end", 3000);
  assert.ok(baton.toasts.some((text) => /rolled back/.test(text)));
  assert.ok(!JSON.stringify(baton.storage.get("drafts")).includes(a));
  assert.deepEqual(cells(await run(watch, "select count(*) from closed")), [[0]]);
  // A form that was never saved leaves no password.
  await baton.command("addConnection");
  const { key } = baton.opened.at(-1);
  baton.secrets.set(`password-${key}`, "x");
  baton.closeTab("connection", key);
  await until(async () => !baton.secrets.has(`password-${key}`), "the password to go");
});

test("newer Baton: runs the selection or the statement at the cursor", async () => {
  const key = await openQuery("main");
  const sql = "select 1 as a;\nselect 2 as b;\n\nselect nope;";
  const at = async (start: number, end = start) => {
    await baton.command("run", { tab: key }, { sql }, { sql: { start, end, cursor: end } });
    return settled(key);
  };
  assert.deepEqual(cells(await at(3)), [[1]]);
  assert.deepEqual(cells(await at(sql.indexOf("b;") + 2)), [[2]]);
  assert.equal(baton.storage.get("history")[0].sql, "select 2 as b");
  assert.match(results(await at(sql.indexOf("nope"))).text, /LINE 4: select nope;/);
  assert.deepEqual(cells(await at(sql.indexOf("select 2"), sql.indexOf(" as b"))), [[2]]);
  assert.equal((await query(key)).body.first.text, sql, "the editor keeps all of it");
  await baton.command("run", { tab: key, all: true }, { sql }, { sql: { start: 0, end: 0, cursor: 0 } });
  assert.equal(results(await settled(key)).first.rows.length, 3);
});

test("newer Baton: completes what is in the database", async () => {
  const key = await openQuery("main");
  const labels = async (text: string) => ((await baton.complete(key, baton.opened.at(-1).params, text)) ?? []).map((one: any) => one.label);
  await run(key, "create table fresh (first_col int, second_col text)");
  await until(async () => (await labels("select * from fre")).includes("fresh"), "the new table");
  assert.deepEqual(await labels("select * from fresh f where f."), ["first_col", "second_col"]);
  assert.deepEqual(await labels('select * from "My Schema".'), ["T;1"]);
});

test("stops a query", async () => {
  const key = await openQuery("main");
  await baton.command("run", { tab: key }, { sql: "select pg_sleep(30)" });
  await sleep(500);
  assert.ok(isRunning(await query(key)));
  const started = Date.now();
  await baton.command("stop", { tab: key });
  assert.equal(results(await settled(key)).text, "Stopped.");
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(cells(await run(key, "select 7")), [[7]]);
});

test("refuses all changes in a read-only connection", async () => {
  const key = await openQuery("ro");
  assert.equal(cells(await run(key, "select * from people")).length, 2);
  for (const sql of [
    "delete from people", "create table x (a int)", "do $$ begin delete from people; end $$", "with d as (delete from people returning *) select * from d",
    "commit; delete from people", "set default_transaction_read_only = off; delete from people", "set transaction_read_only = off; delete from people",
    "begin; delete from people", "select set_config('transaction_read_only', 'off', false); delete from people", "explain analyze delete from people",
  ]) {
    const page = await run(key, sql);
    const body = results(page).second ?? results(page);
    assert.match(body.text ?? "", /25006|25001|read-only/, `${sql}: ${JSON.stringify(body)}`);
  }
  const page = await run(key, "select generate_series(1, 700)");
  assert.equal(results(page).rows.length, 500);
  await baton.command("more", { tab: key });
  assert.equal(results(await query(key)).rows.length, 700);
  assert.equal(cells(await run(key, "select * from people")).length, 2);
});

test("asks before risky SQL", async () => {
  const key = await openQuery("main");
  baton.confirm = false;
  await run(key, "delete from people");
  assert.match(baton.asked.at(-1).title, /all rows/);
  assert.equal(cells(await run(key, "select * from people")).length, 2);
  baton.confirm = true;
});

test("logs in every way", async () => {
  for (const id of ["md5", "plain", "tls"]) {
    const page = await run(await openQuery(id), "select current_user, (select ssl from pg_stat_ssl where pid = pg_backend_pid())");
    assert.equal(cells(page)[0][1], id === "tls", id);
  }
  assert.match(results(await run(await openQuery("notls"), "select 1")).text, /rejects connection|no encryption/);
  assert.match(results(await run(await openQuery("badca"), "select 1")).text, /certificate/);
  assert.match(results(await run(await openQuery("wrong"), "select 1")).text, /28P01|authentication failed/);
  const nopw = await openQuery("nopw");
  assert.match(results(await run(nopw, "select 1")).text, /password/);
  baton.password = "s3cret pässword";
  assert.deepEqual(cells(await run(nopw, "select 1")), [[1]]);
});

test("does without encryption only when told to", async () => {
  // A server that has no TLS: answers `N`, and must get nothing more.
  let more = 0;
  const bare = net.createServer((socket) => {
    socket.once("data", () => {
      socket.write("N");
      socket.on("data", (chunk) => (more += chunk.length));
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => bare.listen(0, "localhost", resolve));

  const add = async (values: object): Promise<string> => {
    await baton.command("addConnection");
    const { key } = baton.opened.at(-1);
    const all = { url: "", name: "", host: "db.test", port: String(PORT), user: "postgres", database: "postgres", readOnly: false, tls: "off", ca: "", servername: "", ...values };
    baton.secrets.set(`password-${key}`, "s3cret pässword");
    await baton.command("saveConnection", { id: key }, all);
    baton.secrets.set(`password-${key}`, "s3cret pässword");
    return key;
  };
  const has = (id: string) => baton.storage.get("connections").some((one: any) => one.id === id);

  const auto = await add({ tls: "auto", port: String((bare.address() as net.AddressInfo).port) });
  assert.match(results(await run(await openQuery(auto), "select 1")).text, /doesn't support TLS.*choose Off/);
  assert.equal(more, 0);
  bare.close();

  baton.confirm = false;
  assert.ok(!has(await add({})), "not saved unless confirmed");
  assert.match(baton.asked.at(-1).title, /db\.test without encryption/);
  baton.confirm = true;

  const page = await run(await openQuery(await add({})), "select ssl from pg_stat_ssl where pid = pg_backend_pid()");
  assert.deepEqual(cells(page), [[false]]);
  assert.match(page.banner.text, /not encrypted/);
  assert.match(results(await run(await openQuery(await add({ user: "plain" })), "select 1")).text, /wants the password unencrypted/);

  const url = await add({ url: `postgres://postgres@db.test:${PORT}/postgres?sslmode=disable`, tls: "auto" });
  assert.equal(baton.storage.get("connections").find((one: any) => one.id === url).tls, "off");
});

/** The table tab that was opened last, when it has loaded. */
const table = (key = baton.opened.findLast((one) => one.view === "table").key) => until(async () => {
  const page = await baton.view("table", key, baton.opened.find((one) => one.key === key).params);
  return page.toolbar[0].command !== "stopTable" && page;
}, "the table");
const tableKey = () => baton.opened.findLast((one) => one.view === "table").key;
const open = async (name: string, more: object = {}, connection = "main") => {
  await baton.command("openTable", { connection, database: "postgres", schema: "public", name, ...more });
  return table();
};
const noFilter = { column: "id", operator: "contains", value: "", where: "", order: "", descending: false };
const filter = async (values: object) => {
  await baton.command("filterRows", { tab: tableKey() }, { ...noFilter, ...values });
  return table();
};
/** What the form has, as Baton gives it to a command. */
const typed = (page: any) => Object.fromEntries(page.body.fields.flatMap((one: any) => one.fields ?? [one]).filter((one: any) => one.id).map((one: any) => [one.id, one.value]));

test("tables: filters, sorts and pages", async () => {
  const query = await openQuery("main");
  await run(query, `create table goods (id int primary key, name text, price numeric, gone boolean);
    insert into goods select g, case when g % 100 = 0 then '50%_off\\' || g else 'item ' || g end, g * 1.5, g % 2 = 0 from generate_series(1, 1200) g`);
  let page = await open("goods");
  assert.equal(page.body.second.rows.length, 500);
  assert.match(page.banner.text, /public\.goods · 500\+ rows$/);
  const ids = () => page.body.second.rows.map((row: any) => row.cells[0]);
  await baton.command("moreRows", { tab: tableKey() });
  await baton.command("moreRows", { tab: tableKey() });
  page = await table();
  assert.deepEqual(ids(), Array.from({ length: 1200 }, (_, i) => i + 1));
  assert.equal(page.body.second.more, undefined);
  page = await filter({ column: "name", value: "50%_off\\" });
  assert.equal(ids().length, 12, "what LIKE treats specially is found as it is");
  page = await filter({ column: "id", operator: ">", value: "1195", where: "gone -- even", order: "price", descending: true });
  assert.deepEqual(ids(), [1200, 1198, 1196]);
  await baton.command("tableToQuery", { tab: tableKey() });
  assert.equal(cells(await run(baton.opened.at(-1).key, (await baton.view("query", baton.opened.at(-1).key)).body.first.text)).length, 3);
  page = await filter({ column: "price", operator: "is null" });
  assert.deepEqual(ids(), []);
  page = await filter({ column: "id", operator: "=", value: "x" });
  assert.match(page.banner.text, /22P02/);
  page = await filter({ where: "true; drop table goods" });
  assert.match(page.banner.text, /42601/);
  await baton.command("clearFilter", { tab: tableKey() });
  page = await table();
  assert.equal(ids().length, 500);
});

const TRICKY = `create table tricky (a int, b text, name text not null, back text, lines text, crlf text, pad char(8), ok boolean, doc jsonb, plain json,
  at timestamptz default now(), num numeric, tags text[], raw bytea, long text, twice int generated always as (a * 2) stored, "We""ird" text, primary key (a, b))`;

test("tables: edits a row and only what was changed", async () => {
  const query = await openQuery("main");
  await run(query, `${TRICKY}; insert into tricky (a, b, name, back, lines, crlf, pad, ok, doc, plain, num, tags, raw, long, "We""ird")
    values (1, 'x''y\\', 'n', 'C:\\dir', E'one\ntwo  three', E'a\r\nb', 'ab', true, '{"a":  1}', '{"b":  [1]}', 1.50, '{a,"b c"}', '\\x00ff', repeat('z', 300000), null), (2, 'x', 'other', null, null, null, null, null, null, null, null, null, null, null, null)`);
  await open("tricky");
  const key = tableKey();
  const rowText = async (a: number) => JSON.stringify(cells(await run(query, `select t::text from (select a,b,name,back,lines,crlf,pad,ok,doc,plain,at,num,tags,raw,md5(long),twice,"We""ird" from tricky) t where a = ${a}`)));
  const [first, second] = [await rowText(1), await rowText(2)];
  const edit = async (change: object) => {
    await baton.command("editRow", { tab: key, row: 0 });
    const page = await baton.view("record", key);
    // Baton's inputs give `\n` for all line ends.
    const values = Object.fromEntries(Object.entries(typed(page)).map(([id, value]) => [id, typeof value === "string" ? value.replaceAll("\r\n", "\n") : value]));
    await baton.command("saveRow", { tab: key }, { ...values, ...change });
    return page;
  };
  const page = await edit({});
  assert.equal(baton.toasts.at(-1), "Nothing was changed.");
  assert.equal(page.body.fields.filter((one: any) => one.type === "note").length, 2, "neither the generated nor the long one can be typed");

  const asked = baton.asked.length;
  baton.confirm = false;
  await edit({ v2: "no" });
  assert.equal(baton.asked.length, asked + 1);
  assert.equal(await rowText(1), first, "not without a yes");
  baton.confirm = true;

  // Each kind of value can be replaced, and the check that it is still the old one fits its type.
  for (const [id, value] of Object.entries({ v2: "it's \\ \"new\"", v3: "D:\\", v4: "x\ny", v5: "c", v6: "cd", v7: "f", v8: '{"z": null}', v9: "[1,  2]", v11: "2.50", v12: "{x}", v13: "\\x01", v16: "w" })) {
    await edit({ [id]: value });
    const record = await baton.view("record", key);
    assert.equal(record.banner?.tone, undefined, `${id}: ${JSON.stringify(record.banner)}`);
  }
  assert.deepEqual(cells(await run(query, `select name, back, lines, crlf, rtrim(pad), ok, doc::text, plain::text, num::text, tags::text, raw::text, length(long), "We""ird" from tricky where a = 1`)), [
    ["it's \\ \"new\"", "D:\\", "x\ny", "c", "cd", false, '{"z": null}', "[1,  2]", "2.50", "{x}", "\\x01", 300000, "w"],
  ]);
  await edit({ n3: true, v11: "" });
  assert.deepEqual(cells(await run(query, "select back, num from tricky where a = 1")), [[null, null]]);
  await edit({ v4: "" });
  assert.deepEqual(cells(await run(query, "select lines from tricky where a = 1")), [[""]], "an empty text is not NULL");
  await edit({ v0: "10" });
  assert.deepEqual(cells(await run(query, "select a, twice from tricky order by a")), [[2, 4], [10, 20]]);
  assert.equal(await rowText(2), second, "the other row was never touched");
});

test("tables: edits cells", async () => {
  const query = await openQuery("main");
  await run(query, `create table cells (id int primary key, name varchar(10) not null, ok boolean, num numeric(6,2), doc jsonb, tags text[], raw bytea, at timestamptz);
    insert into cells values (1, 'a', true, 1.5, '{"a": 1}', '{x}', '\\x01', '2020-01-02 03:04:05+00'), (2, 'b', null, null, null, null, null, null)`);
  await open("cells");
  const now = async () => cells(await run(query, "select name, ok, num, doc, tags, raw, at = '2021-01-01' from cells where id = 1"))[0];
  for (const [column, value] of [[1, "it's"], [2, "false"], [3, "2"], [4, '{"b":2}'], [5, "{y,z}"], [6, "\\x02"], [7, "2021-01-01"]] as [number, string][]) await baton.edit(await table(), 0, column, value);
  assert.deepEqual(await now(), ["it's", false, "2.00", '{"b": 2}', "{y,z}", "\\x02", true]);
  assert.deepEqual((await table()).body.second.rows[0].cells.slice(0, 6), [1, "it's", false, "2.00", '{"b": 2}', "{y,z}"], "as the server writes them");
  await baton.edit(await table(), 0, 2, null);
  assert.equal((await now())[1], null);
  await assert.rejects(baton.edit(await table(), 0, 1, "much too long for it"), /value too long/);
  await assert.rejects(baton.edit(await table(), 0, 3, "x"), /invalid input syntax/);
  await run(query, "update cells set name = 'theirs' where id = 1");
  await assert.rejects(baton.edit(await table(), 0, 1, "mine"), /someone changed/);
  assert.equal((await now())[0], "theirs");

  // Asks first when the user wants that; without a yes, nothing is changed.
  baton.set({ confirmCells: true });
  await baton.command("reloadTable", { tab: tableKey() });
  baton.confirm = false;
  await baton.edit(await table(), 0, 1, "no");
  assert.match(baton.asked.at(-1).text, /UPDATE "public"\."cells"\nSET "name" = 'no'/);
  assert.equal((await now())[0], "theirs");
  baton.confirm = true;
  baton.set({ confirmCells: false });
});

test("tables: never overwrites what someone else changed", async () => {
  const query = await openQuery("main");
  await run(query, "create table shared (id int primary key, a text, b text); insert into shared values (1, 'old', 'b'), (2, 'x', 'y')");
  await open("shared");
  const key = tableKey();
  await baton.command("editRow", { tab: key, row: 0 });
  const values = typed(await baton.view("record", key));
  await run(query, "update shared set a = 'theirs' where id = 1");
  await baton.command("saveRow", { tab: key }, { ...values, v1: "mine" });
  assert.match((await baton.view("record", key)).banner.text, /Nothing was changed/);
  assert.deepEqual(cells(await run(query, "select a from shared where id = 1")), [["theirs"]]);
  // Another column is fine.
  await baton.command("saveRow", { tab: key }, { ...values, v2: "mine" });
  assert.deepEqual(cells(await run(query, "select a, b from shared where id = 1")), [["theirs", "mine"]]);
  // A rule or trigger that makes it more or fewer rows.
  await run(query, "create function skip() returns trigger language plpgsql as 'begin return null; end'; create trigger skip before delete on shared for each row execute function skip()");
  await assert.rejects(baton.command("deleteRow", { tab: key, row: 0 }), /Nothing was changed/);
  assert.deepEqual(cells(await run(query, "select count(*) from pg_stat_activity where state like 'idle in transaction%'")), [[0]]);
});

test("tables: adds and deletes rows", async () => {
  const query = await openQuery("main");
  await run(query, `create table parent (id int generated by default as identity primary key, name text not null, made date default '2026-01-02');
    create table child (id serial primary key, parent int references parent on delete cascade)`);
  await open("parent");
  const key = tableKey();
  await baton.command("addRow", { tab: key });
  const blank = typed(await baton.view("record", key));
  await baton.command("saveRow", { tab: key }, blank);
  assert.match((await baton.view("record", key)).banner.text, /23502/);
  await baton.command("saveRow", { tab: key }, { ...blank, v1: "김" });
  assert.deepEqual((await table(key)).body.second.rows.map((row: any) => row.cells.slice(1)), [["김", "2026-01-02"]]);
  await run(query, "insert into child (parent) select id from parent");
  await baton.command("reloadTable", { tab: key });
  await baton.command("deleteRow", { tab: key, row: 0 });
  assert.match(baton.asked.at(-1).text, /Rows of child .*DELETE FROM "public"\."parent"/s);
  assert.deepEqual((await table(key)).body.second.rows, []);
  assert.deepEqual(cells(await run(query, "select count(*) from child")), [[0]]);
});

test("tables: no edits where they aren't safe", async () => {
  const query = await openQuery("main");
  await run(query, "create table nokey (a int); insert into nokey values (1); create view seen as select * from nokey");
  for (const [name, connection, why] of [["nokey", "main", /no primary key/], ["seen", "main", /only tables/], ["people", "ro", /read-only/]] as const) {
    const page = await open(name, {}, connection);
    assert.match(page.banner.text, why);
    assert.equal(page.body.second.rows[0].command.command, "viewRow");
    await assert.rejects(baton.command("editRow", { tab: tableKey(), row: 0 }));
    await assert.rejects(baton.command("deleteRow", { tab: tableKey(), row: 0 }));
    await assert.rejects(baton.command("addRow", { tab: tableKey() }));
  }
  await baton.command("viewRow", { tab: tableKey(), row: 0 });
  assert.equal((await baton.view("row", baton.opened.at(-1).key)).body.first.rows.length, 9);
});

test("tables: wide ones are edited in pages", async () => {
  const query = await openQuery("main");
  await run(query, `create table wide (id int primary key, ${Array.from({ length: 119 }, (_, i) => `c${i} text`).join()}); insert into wide (id) values (1)`);
  await open("wide");
  const key = tableKey();
  await baton.command("editRow", { tab: key, row: 0 });
  let page = await baton.view("record", key);
  assert.ok(page.body.fields.flatMap((one: any) => [one, ...(one.fields ?? [])]).length <= 100);
  await baton.command("recordPage", { tab: key, page: 3 }, { ...typed(page), v1: "first" });
  page = await baton.view("record", key);
  await baton.command("saveRow", { tab: key }, { ...typed(page), v119: "last" });
  assert.deepEqual(cells(await run(query, "select c0, c118, c1 from wide")), [["first", "last", null]]);
});

test("structure: the SQL makes the same table again", async () => {
  const query = await openQuery("main");
  await run(query, `create table base (id bigint generated always as identity primary key, code varchar(10) not null unique default 'a''b', n int check (n > 0), twice int generated always as (n * 2) stored);
    create index base_low on base (lower(code)) where n > 1; comment on table base is 'it''s'; comment on column base.n is 'back\\slash';
    create table leaf (id int primary key, base bigint references base on delete cascade, "Odd ""name" text);
    create function noop() returns trigger language plpgsql as 'begin return new; end'; create trigger noop before insert on leaf for each row execute function noop();
    create table parted (day date not null, v int) partition by range (day); create view both_ as select b.id, l.base from base b join leaf l on l.base = b.id`);
  const sql: Record<string, string> = {};
  for (const name of ["base", "leaf", "parted", "both_"]) {
    const page = await open(name, { structure: true });
    sql[name] = page.body.second.text;
    if (name === "base") {
      const sections = page.body.first.second.sections.map((one: any) => [one.id, one.rows.length]);
      assert.deepEqual(sections, [["constraints", 3], ["indexes", 3], ["incoming", 1]]);
      assert.equal(page.body.first.second.sections[2].rows[0].command.args.name, "leaf");
    }
  }
  await run(query, "alter table leaf rename to leaf0; drop view both_; drop table leaf0, base, parted");
  for (const name of ["base", "leaf", "parted", "both_"]) {
    const page = await run(query, sql[name]);
    assert.ok(!JSON.stringify(results(page)).includes("ERROR"), `${sql[name]}\n${JSON.stringify(results(page))}`);
    assert.equal((await (async () => { await open(name, { structure: true }); await baton.command("reloadTable", { tab: tableKey() }); return table(); })()).body.second.text, sql[name]);
  }
});

test("finds tables by name and column", async () => {
  await run(await openQuery("main"), "create table findme_orders (zebra_id int)");
  await baton.command("connect", { id: "main", database: "postgres" });
  const rows = async () => (await baton.view("connections")).body.sections[0].rows.find((row: any) => row.id === "main").children.map((one: any) => [one.title, one.subtitle]);
  baton.input = "ORDERS findme";
  await baton.command("findTable");
  assert.deepEqual(await rows(), [["findme_orders", "public"]]);
  baton.input = "zebra";
  await baton.command("findTable");
  assert.deepEqual(await rows(), [["findme_orders", "public · zebra_id"]]);
  await baton.command("clearSearch");
  assert.equal((await rows())[0][0], "public");
});

test("tables: many big ones fit", async () => {
  const query = await openQuery("main");
  await run(query, "create table heavy (id int primary key, t text); insert into heavy select g, repeat('가', 3000) from generate_series(1, 3000) g");
  for (const name of ["heavy1", "heavy2", "heavy3", "heavy4"]) {
    await run(query, `create table ${name} as table heavy; alter table ${name} add primary key (id)`);
    await open(name);
    for (let i = 0; i < 4; i++) await baton.command("moreRows", { tab: tableKey() });
    assert.ok((await table()).body.second.rows.length >= 1000);
  }
  const first = baton.opened.find((one) => one.view === "table" && one.title === "heavy1").key;
  assert.equal((await table(first)).body.button.command, "reloadTable", "the oldest was emptied");
});

/** The export tab that was opened last, when it is done. */
const exported = () => until(async () => {
  const key = baton.opened.findLast((one) => one.view === "export").key;
  const page = await baton.view("export", key);
  return page.toolbar[0].command !== "stopExport" && { key, page, text: page.body.second.type === "code" ? (page.body.second.text as string) : undefined };
}, "the export");
const reexport = async (values: object) => {
  await baton.command("makeExport", { tab: baton.opened.findLast((one) => one.view === "export").key }, { format: "csv", header: true, bom: false, ...values });
  return exported();
};

test("export: rows of a table in every format", async () => {
  const query = await openQuery("main");
  await run(query, `create table exp (id int primary key, name text, price numeric, ok boolean, doc jsonb, big bigint, "a|b" text);
    insert into exp values (1, 'a,b', 1.50, true, '{"x": [1, 2]}', 9007199254740993, 'x|y'), (2, 'say "hi"', null, false, null, -1, E'two\nlines'),
      (3, '', 'NaN', null, '"s"', null, ' 김 '), (4, 'not in the filter', 1, true, null, 1, null)`);
  await open("exp");
  await filter({ where: "id <= 3" });
  await baton.command("exportTable", { tab: tableKey() });
  let { key, page, text } = await exported();
  assert.equal(text, `id,name,price,ok,doc,big,a|b\n1,"a,b",1.50,t,"{""x"": [1, 2]}",9007199254740993,x|y\n2,"say ""hi""",,f,,-1,"two\nlines"\n3,"",NaN,,"""s""",," 김 "\n`);
  assert.match(page.banner.text, /^3 rows · .* · with the filter of the table$/);
  ({ text } = await reexport({ header: false, format: "tsv" }));
  assert.equal(text!.split("\n")[0], `1\ta,b\t1.50\tt\t"{""x"": [1, 2]}"\t9007199254740993\tx|y`);

  ({ text } = await reexport({ format: "json" }));
  assert.deepEqual(JSON.parse(text!), [
    { id: 1, name: "a,b", price: 1.5, ok: true, doc: { x: [1, 2] }, big: 9007199254740992, "a|b": "x|y" },
    { id: 2, name: 'say "hi"', price: null, ok: false, doc: null, big: -1, "a|b": "two\nlines" },
    { id: 3, name: "", price: "NaN", ok: null, doc: "s", big: null, "a|b": " 김 " },
  ]);
  assert.match(text!, /"big": 9007199254740993/, "big numbers as they are");

  ({ text } = await reexport({ format: "markdown" }));
  assert.equal(text!.split("\n").slice(0, 3).join("\n"), "| id | name | price | ok | doc | big | a\\|b |\n| ---: | --- | ---: | --- | --- | ---: | --- |\n| 1 | a,b | 1.50 | t | {\"x\": [1, 2]} | 9007199254740993 | x\\|y |");

  // The INSERT statements make the same rows again.
  ({ text } = await reexport({ format: "sql" }));
  assert.match(text!, /^INSERT INTO "public"\."exp" \("id", "name", "price", "ok", "doc", "big", "a\|b"\) VALUES\n  \(1, 'a,b', 1\.50, TRUE, /);
  const rowsOf = async () => JSON.stringify(cells(await run(query, "select e::text from exp e order by id")));
  const before = await rowsOf();
  await run(query, `delete from exp where id <= 3; ${text}`);
  assert.equal(await rowsOf(), before);

  ({ text } = await reexport({ bom: true }));
  await baton.command("saveExport", { tab: key }, { format: "csv", header: true, bom: true });
  assert.match((await exported()).page.banner.text, /saved to exp-/);
  const [[name, content]] = [...baton.saved];
  assert.match(name, /^exp-\d{8}-\d{6}\.csv$/);
  assert.equal(content, `\uFEFF${text}`);
});

test("export: as much as fits, never cut values", async () => {
  const query = await openQuery("main");
  await run(query, "create table wideexp (id int primary key, t text); insert into wideexp select g, repeat('가', 500) from generate_series(1, 3000) g");
  await open("wideexp");
  await baton.command("exportTable", { tab: tableKey() });
  const { key, page, text } = await exported();
  const rows = text!.trimEnd().split("\n").length - 1;
  assert.ok(rows > 500 && rows < 700, String(rows));
  assert.ok(Buffer.byteLength(text!) <= 1_000_000);
  assert.match(page.banner.text, new RegExp(`shows the first ${rows} rows`));
  // The file has them all.
  baton.saved.clear();
  await baton.command("saveExport", { tab: key }, { format: "csv", header: true, bom: false });
  await exported();
  const [content] = [...baton.saved.values()];
  assert.equal(content.trimEnd().split("\n").length, 3_001);
  assert.ok(content.startsWith(text!), "it goes on where the preview ends");

  await run(query, "insert into wideexp values (0, repeat('x', 300000))");
  await baton.command("reloadTable", { tab: tableKey() });
  await table();
  await baton.command("exportTable", { tab: tableKey() });
  const failed = await exported();
  assert.equal(failed.text, undefined);
  assert.match(failed.page.body.second.text, /over 256 KB/);
});

test("export: results of a query", async () => {
  const query = await openQuery("main");
  await run(query, "create table qexp (n int); insert into qexp select generate_series(1, 700)");
  await run(query, "select n, n % 2 = 0 as even from public.qexp -- a comment\nwhere n <= 600 order by n");
  await baton.command("exportResult", { tab: query });
  let { page, text } = await exported();
  assert.equal(text!.split("\n").length - 2, 500);
  assert.match(page.banner.text, /only the 500 rows that were loaded/);
  ({ text } = await reexport({ format: "sql" }));
  assert.match(text!, /^INSERT INTO public\.qexp \("n", "even"\) VALUES\n  \(1, FALSE\),/);
  assert.equal(text!.match(/INSERT INTO/g)!.length, 5);
  await run(query, "select 1 as a, 2 as a");
  await baton.command("exportResult", { tab: query });
  ({ text } = await reexport({ format: "json" }));
  assert.deepEqual(JSON.parse(text!), [{ a: 1, a_2: 2 }]);
  ({ text } = await reexport({ format: "sql" }));
  assert.match(text!, /^INSERT INTO result /);
});

test("tables: follows foreign keys both ways", async () => {
  const query = await openQuery("main");
  await run(query, `create table fkp (a int, b text, name text, primary key (a, b));
    create table fkc (id int primary key, pa int, pb text, foreign key (pa, pb) references fkp);
    insert into fkp values (1, 'x''s', 'one'), (2, 'y', 'two'); insert into fkc values (10, 1, 'x''s'), (11, 1, 'x''s'), (12, 2, 'y'), (13, null, null)`);
  let page = await open("fkc");
  const labels = (row: number) => page.body.second.rows[row].menu.map((one: any) => one.label);
  assert.ok(labels(0).includes("Go to fkp (pa, pb)"));
  assert.ok(!labels(3).some((one: string) => one.startsWith("Go to")), "a NULL refers to nothing");
  const follow = (row: number, label: string) => baton.command("followKey", page.body.second.rows[row].menu.find((one: any) => one.label === label).args);
  await follow(0, "Go to fkp (pa, pb)");
  page = await table();
  assert.equal(page.title, "fkp");
  assert.deepEqual(page.body.second.rows.map((row: any) => row.cells), [[1, "x's", "one"]]);
  assert.equal(typed({ body: page.body.first }).where, `"a" = '1' AND "b" = 'x''s'`);
  await follow(0, "Rows of fkc that refer to it");
  page = await table();
  assert.deepEqual(page.body.second.rows.map((row: any) => row.cells[0]), [10, 11]);
});

test("shows the tree", async () => {
  await baton.command("connect", { id: "main" });
  const find = (page: any) => page.body.sections[0].rows.find((row: any) => row.id === "main");
  let row = find(await baton.view("connections"));
  assert.equal(row.tone, "ok", JSON.stringify(row));
  assert.deepEqual(row.children.map((one: any) => one.title), ["public", "My Schema", "Other databases"]);
  const people = row.children[0].children.find((one: any) => one.title === "people");
  assert.equal(people.children.length, 9);
  assert.equal(people.children[2].title, 'Weird "col');
  assert.equal(people.children[4].subtitle, "numeric(30,10)");
  await baton.command("openTable", row.children[1].children[0].command.args);
  assert.deepEqual((await table()).body.second.rows, []);
  await baton.command("writeSelect", people.command.args);
  assert.match((await query(baton.opened.at(-1).key)).body.first.text, /"Weird ""col"/);
  await baton.command("connect", { id: "main", database: "other" });
  row = find(await baton.view("connections"));
  assert.equal(row.subtitle, "other");
  await baton.command("connect", { id: "wrong" });
  assert.equal((await baton.view("connections")).body.sections[0].rows.find((one: any) => one.id === "wrong").tone, "danger");
});

test("adds a connection from an address", async () => {
  await baton.command("addConnection");
  const { key } = baton.opened.at(-1);
  await baton.view("connection", key);
  const values = { url: `postgres://postgres:${encodeURIComponent("s3cret pässword")}@localhost:${PORT}/other`, name: "", host: "localhost", port: "5432", user: "", database: "", readOnly: false, tls: "auto", ca: "", servername: "" };
  await baton.command("testConnection", { id: key }, values);
  const page = await baton.view("connection", key);
  assert.match(page.banner.text, /Connected to PostgreSQL 17/);
  assert.ok(!JSON.stringify(page).includes("s3cret"));
  await baton.command("saveConnection", { id: key }, { ...values, url: "", user: "postgres", database: "other", port: String(PORT) });
  assert.ok(!JSON.stringify([...baton.storage]).includes("s3cret"));
  assert.deepEqual(cells(await run(await openQuery(key), "select current_database()")), [["other"]]);
  await baton.command("deleteConnection", { id: key });
  assert.ok(!baton.secrets.has(`password-${key}`));
});

test("saves queries and keeps a history without passwords", async () => {
  const key = await openQuery("main");
  baton.input = "내 쿼리";
  await baton.command("saveQuery", { tab: key }, { sql: "select 42 as answer" });
  await baton.command("openSaved", baton.storage.get("saved")[0]);
  assert.equal(baton.opened.at(-1).key, key, "goes to the tab that is open");
  assert.equal((await query(key)).title, "내 쿼리");
  await run(key, "select 43");
  await run(key, "alter role plain password 'topsecret'");
  const kept = JSON.stringify([...baton.storage]);
  assert.ok(!kept.includes("topsecret"));
  assert.equal(baton.storage.get("history")[0].sql, "select 43");
});

test("survives big results", async () => {
  const key = await openQuery("main");
  let page = await run(key, "select repeat('가', 1000000) as wide, g from generate_series(1, 300) g");
  assert.ok(results(page).rows.length > 0, JSON.stringify(page).slice(0, 500));
  page = await run(key, "select repeat('x', 20000000)");
  assert.match(cells(page)[0][0], /over 8 MB/);
  for (let i = 0; i < 4; i++) {
    page = await run(await openQuery("main"), "select g, repeat(md5(g::text), 60) a, repeat('나', 900) b from generate_series(1, 100000) g");
    assert.ok(results(page).rows.length >= 400);
  }
  page = await run(key, `select ${Array.from({ length: 150 }, (_, i) => `${i} as c${i}`).join()}`);
  assert.equal(results(page).columns.length, 100);
  assert.match(page.banner.text, /100 columns/);
  await baton.command("openRow", { tab: key, row: 0 });
  assert.equal((await baton.view("row", key)).body.first.rows.length, 150);
});

test("notices, COPY and empty statements", async () => {
  const key = await openQuery("main");
  assert.match(results(await run(key, "do $$ begin raise notice 'hello %', 1; end $$")).text, /NOTICE: hello 1/);
  assert.match(results(await run(key, "copy people from stdin")).text, /COPY FROM STDIN isn't supported/);
  assert.match(results(await run(key, "copy people to stdout")).text, /COPY 2/);
  assert.match(results(await run(key, "set statement_timeout = 50; select pg_sleep(5)")).second.text, /statement timeout/);
  await run(key, "set statement_timeout = 0");
  assert.equal(results(await run(key, "vacuum people")).text, "VACUUM");
  assert.deepEqual(cells(await run(key, "select 1")), [[1]]);
});

test("connects again, and never uses more than the sockets there are", async () => {
  const key = await openQuery("main");
  await run(key, "select 1");
  await run(await openQuery("main"), "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and usename = 'postgres'");
  await sleep(200);
  let page = await run(key, "select 5");
  if (results(page).type === "code") page = await run(key, "select 5");
  assert.deepEqual(cells(page), [[5]]);
  for (let i = 0; i < 20; i++) assert.deepEqual(cells(await run(await openQuery("main"), `select ${i}`)), [[i]]);
  assert.ok(baton.openSockets <= 13, String(baton.openSockets));
  assert.equal(baton.stopped, null);
  // Errors that the other tests make on purpose are there too; mistakes in the code aren't among them.
  assert.deepEqual(baton.logs.filter((text) => /TypeError|ReferenceError|RangeError|undefined|not in this test/.test(text)), []);
});
