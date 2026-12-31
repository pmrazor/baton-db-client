// The built extension in Baton's helper process, against SQLite files. BATON_EXT_HOST: the path of baton-ext-host.
// With REAL_BRIDGE set, the host is one that has Baton's own SQLite and saving behind it; those that stop a query need that.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";

import { Baton } from "./baton.ts";

const { BATON_EXT_HOST: host, REAL_BRIDGE: real } = process.env;
if (!host) throw new Error("Set BATON_EXT_HOST");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "db-client-lite-"));
process.env.SAVE_DIR = dir;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let baton: Baton;

async function until<T>(get: () => Promise<T | false | undefined | null>, what: string, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await get();
    if (value) return value;
    assert.equal(baton.stopped, null);
    await sleep(20);
  }
  throw new Error(`waited too long for ${what}`);
}

/** Someone else who uses the same file. */
function outside<T>(name: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(dir, name), { timeout: 5_000 });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** Adds a connection through the form. */
async function connect(name: string, more: object = {}): Promise<string> {
  await baton.command("addConnection");
  const { key } = baton.opened.at(-1);
  await baton.command("connectionKind", { id: key }, { kind: "sqlite" });
  baton.picks = path.join(dir, name);
  await baton.command("pickFile", { id: key, create: !fs.existsSync(baton.picks) }, { kind: "sqlite", name: "", readOnly: false, ...more });
  await baton.command("saveConnection", { id: key }, { kind: "sqlite", name: "", readOnly: false, ...more });
  const page = await baton.view("connection", key);
  assert.equal(page.banner.tone, "ok", page.banner.text);
  return key;
}

const query = (key: string) => {
  const { params } = baton.opened.find((one) => one.view === "query" && one.key === key);
  return baton.view("query", key, params);
};
const results = (page: any) => (page.body.second.type === "split" && page.body.second.first.type === "list" ? page.body.second.second : page.body.second);
const settled = (key: string) => until(async () => {
  const page = await query(key);
  return page.toolbar[0].command !== "stop" && page;
}, "the query");
async function openQuery(id: string): Promise<string> {
  await baton.command("newQuery", { id });
  return baton.opened.at(-1).key;
}
async function run(key: string, sql: string): Promise<any> {
  await baton.command("run", { tab: key }, { sql });
  return settled(key);
}
const cells = (page: any) => {
  assert.ok(results(page).rows, JSON.stringify(results(page)));
  return results(page).rows.map((row: any) => row.cells);
};
const said = (page: any): string => results(page).text;
const fine = (page: any) => assert.ok(!JSON.stringify(page.body.second).includes("circle-x") && !/^ERROR/.test(said(page) ?? ""), JSON.stringify(page.body.second));

const tableKey = () => baton.opened.findLast((one) => one.view === "table").key;
const table = () => until(async () => {
  const page = await baton.view("table", tableKey());
  return page.toolbar[0].command !== "stopTable" && page;
}, "the table");
async function open(id: string, name: string, more: object = {}): Promise<any> {
  await baton.command("openTable", { connection: id, database: "x", schema: "main", name, structure: false, ...more });
  let page = await table();
  if (page.body.button) {
    await baton.command("reloadTable", { tab: tableKey() });
    page = await table();
  }
  return page;
}
const shown = async () => (await table()).body.second.rows.map((row: any) => row.cells);
const exported = () => until(async () => {
  const { key } = baton.opened.findLast((one) => one.view === "export");
  const page = await baton.view("export", key);
  return page.toolbar[0].command !== "stopExport" && { key, page, text: page.body.second.text as string };
}, "the export");
const saved = (name: string): string => (real ? fs.readFileSync(path.join(dir, name), "utf8") : baton.saved.get(name)!);

before(async () => {
  baton = new Baton(host, fs.readFileSync(new URL("../extension/main.js", import.meta.url), "utf8"));
  baton.start();
  await sleep(300);
});
after(() => {
  baton.end();
  fs.rmSync(dir, { recursive: true });
});

test("sqlite: the form picks a file", async () => {
  await baton.command("addConnection");
  const { key } = baton.opened.at(-1);
  await baton.command("connectionKind", { id: key }, { kind: "sqlite" });
  let page = await baton.view("connection", key);
  assert.deepEqual(page.body.fields.map((one: any) => one.id ?? one.type), ["kind", "name", "readOnly", "note"]);
  await baton.command("saveConnection", { id: key }, { kind: "sqlite", name: "x", readOnly: false });
  assert.match((await baton.view("connection", key)).banner.text, /Choose a file first/);

  baton.picks = null;
  await baton.command("pickFile", { id: key }, { kind: "sqlite", name: "", readOnly: true });
  assert.match(JSON.stringify((await baton.view("connection", key)).body), /Choose a SQLite file/, "canceled");
  assert.deepEqual([baton.asked.at(-1).write, baton.asked.at(-1).create], [false, false]);

  outside("form.db", (db) => db.exec("CREATE TABLE t(a)"));
  baton.picks = path.join(dir, "form.db");
  await baton.command("pickFile", { id: key }, { kind: "sqlite", name: "", readOnly: true });
  page = await baton.view("connection", key);
  assert.equal(page.body.fields[1].value, "form.db");
  await baton.command("testConnection", { id: key }, { kind: "sqlite", name: "form.db", readOnly: true });
  assert.match((await baton.view("connection", key)).banner.text, /^Connected to SQLite 3\./);
  // It was picked for reading only.
  await baton.command("saveConnection", { id: key }, { kind: "sqlite", name: "form.db", readOnly: false });
  assert.match((await baton.view("connection", key)).banner.text, /only opened for reading/);

  fs.writeFileSync(path.join(dir, "no.db"), "This is not a database, but it is long enough to look like something. ".repeat(20));
  baton.picks = path.join(dir, "no.db");
  await baton.command("pickFile", { id: key }, { kind: "sqlite", name: "", readOnly: false });
  await baton.command("testConnection", { id: key }, { kind: "sqlite", name: "", readOnly: false });
  assert.match((await baton.view("connection", key)).banner.text, /not a database/);

  // Back to a server: nothing of the file is left.
  await baton.command("connectionKind", { id: key }, { kind: "postgres", name: "", readOnly: false });
  page = await baton.view("connection", key);
  assert.match(JSON.stringify(page.body.fields), /"value":"localhost".*"value":"5432".*"value":"postgres"/);
});

test("sqlite: shows values of all kinds", async () => {
  const key = await openQuery(await connect("values.db"));
  let page = await run(key, `SELECT 1 AS i, 9007199254740993 AS big, 0.1 + 0.2 AS r, 1e999 AS inf, 'it''s 한글' AS t, X'00ff' AS b, NULL AS n, 1 AS i, '' AS empty`);
  assert.deepEqual(cells(page), [[1, "9007199254740993", 0.30000000000000004, "Inf", "it's 한글", "0x00ff", null, 1, ""]]);
  assert.deepEqual(results(page).columns.map((one: any) => one.title), ["i", "big", "r", "inf", "t", "b", "n", "i", "empty"]);
  assert.equal(results(page).columns[0].align, "right");
  page = await run(key, "SELECT 1 WHERE 0");
  assert.deepEqual(results(page).rows, []);
  page = await run(key, "CREATE TABLE t(a INTEGER PRIMARY KEY, b TEXT)");
  assert.equal(said(page), "CREATE TABLE");
  page = await run(key, "INSERT INTO t(b) VALUES ('x'), ('y'), ('z')");
  assert.equal(said(page), "INSERT 3");
  page = await run(key, "UPDATE t SET b = b || '!' WHERE a > 1 RETURNING a, b");
  assert.deepEqual(cells(page), [[2, "y!"], [3, "z!"]]);
  page = await run(key, "SELECT length(x), x FROM (SELECT printf('%.*c', 300000, 'x') AS x)");
  assert.match(page.banner.text, /1 rows/);
});

test("sqlite: loads pages", async () => {
  const id = await connect("pages.db");
  const key = await openQuery(id);
  baton.settings.pageSize = 500;
  fine(await run(key, "CREATE TABLE big(x INTEGER, pad TEXT); WITH RECURSIVE r(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM r WHERE x < 30000) INSERT INTO big SELECT x, 'pad ' || x FROM r"));
  let page = await run(key, "SELECT x FROM big ORDER BY x DESC -- the last first");
  assert.equal(results(page).rows.length, 500);
  // Past what is read ahead.
  for (let i = 0; i < 12; i++) await baton.command("more", { tab: key });
  page = await query(key);
  assert.deepEqual(cells(page).map(([x]: number[]) => x), Array.from({ length: 6_500 }, (_, i) => 30_000 - i));

  await run(key, "SELECT x FROM big ORDER BY x");
  outside("pages.db", (db) => db.exec("DELETE FROM big WHERE x = 1"));
  for (let i = 0; i < 9; i++) await baton.command("more", { tab: key });
  await assert.rejects(baton.command("more", { tab: key }), /changed meanwhile/);
  page = await query(key);
  assert.equal(results(page).rows.length, 5_000);
  assert.match(page.banner.text, /the rest was not loaded/);

  await run(key, "SELECT x FROM big ORDER BY random()");
  for (let i = 0; i < 9; i++) await baton.command("more", { tab: key });
  await assert.rejects(baton.command("more", { tab: key }), /can't be read/);
});

test("sqlite: errors and transactions", async () => {
  const id = await connect("tx.db");
  const key = await openQuery(id);
  let page = await run(key, "SELECT nope");
  assert.match(said(page), /^ERROR: no such column: nope/);
  await run(key, "CREATE TABLE t(a INTEGER PRIMARY KEY); CREATE TABLE log(a); CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.a); SELECT CASE WHEN 1 THEN 2 END; END; INSERT INTO t VALUES (1)");
  assert.deepEqual(cells(await run(key, "SELECT * FROM log")), [[1]]);

  page = await run(key, "BEGIN; INSERT INTO t VALUES (2)");
  assert.match(page.banner.text, /a transaction is open/);
  page = await run(key, "INSERT INTO t VALUES (2)");
  assert.match(said(page), /UNIQUE constraint failed/);
  assert.match(page.banner.text, /a transaction is open/, "an error doesn't end it");
  assert.equal(outside("tx.db", (db) => db.prepare("SELECT count(*) AS n FROM t").get()!.n), 1);
  await baton.command("endTransaction", { tab: key, sql: "COMMIT" });
  assert.equal(outside("tx.db", (db) => db.prepare("SELECT count(*) AS n FROM t").get()!.n), 2);
  assert.doesNotMatch((await query(key)).banner.text, /transaction/);

  page = await run(key, "SAVEPOINT s; INSERT INTO t VALUES (3)");
  assert.match(page.banner.text, /a transaction is open/);
  page = await run(key, "ROLLBACK TO s; RELEASE s");
  assert.doesNotMatch(page.banner.text, /transaction/);
  await run(key, "BEGIN; INSERT INTO t VALUES (9)");
  baton.closeTab("query", key);
  await until(async () => /rolled back/.test(baton.toasts.at(-1) ?? ""), "the notice");
  await until(async () => outside("tx.db", (db) => { db.exec("INSERT INTO t VALUES (10)"); return true; }), "the lock");
  assert.equal(outside("tx.db", (db) => db.prepare("SELECT count(*) AS n FROM t WHERE a = 9").get()!.n), 0);
});

test("sqlite: a read-only connection refuses all changes", async () => {
  outside("ro.db", (db) => db.exec("CREATE TABLE t(a INTEGER PRIMARY KEY); INSERT INTO t VALUES (1)"));
  const id = await connect("ro.db", { readOnly: true });
  const key = await openQuery(id);
  assert.deepEqual(cells(await run(key, "SELECT * FROM t")), [[1]]);
  for (const sql of ["INSERT INTO t VALUES (2)", "DROP TABLE t", "CREATE TABLE u(a)", "PRAGMA user_version = 3"]) assert.match(said(await run(key, sql)), /ERROR.*readonly/, sql);
  const page = await open(id, "t");
  assert.match(page.banner.text, /read-only/);
  assert.equal(page.body.second.edit ?? null, null);
});

test("sqlite: the tree, even with a view that is broken", async () => {
  outside("tree.db", (db) => db.exec(`CREATE TABLE People(id INTEGER PRIMARY KEY, name TEXT NOT NULL); CREATE VIEW good AS SELECT name FROM People;
    CREATE VIEW broken AS SELECT nope FROM gone; CREATE VIRTUAL TABLE notes USING fts5(body); CREATE TABLE "odd ""name"("a b" TEXT)`));
  const id = await connect("tree.db");
  await baton.command("connect", { id });
  const row = (await baton.view("connections")).body.sections[0].rows.find((one: any) => one.id === id);
  assert.equal(row.subtitle, "tree.db");
  assert.match(row.tooltip, /^tree\.db · SQLite 3/);
  assert.ok(!row.menu.some((one: any) => /password/.test(one.label)));
  const [main] = row.children;
  assert.deepEqual(main.children.map((one: any) => [one.title, one.icon]), [["broken", "eye"], ["good", "eye"], ["notes", "rows-2"], ['odd "name', "rows-2"], ["People", "rows-2"]]);
  assert.deepEqual(main.children[4].children.map((one: any) => [one.title, one.subtitle, one.icon, one.detail ?? null]), [["id", "INTEGER", "star", "null"], ["name", "TEXT", "dash", null]]);
  const page = await open(id, 'odd "name');
  assert.deepEqual(page.body.second.rows, []);

  const key = await openQuery(id);
  const offered = async (sql: string) => (await baton.complete(key, null, sql)).map((one: any) => one.insert ?? one.label);
  assert.ok((await offered("select * from ")).includes('"odd ""name"'));
  assert.ok((await offered("select * from [People] p where p.")).includes("name"));
  assert.ok((await offered("PRA")).includes("PRAGMA"));
});

test("sqlite: edits cells", async () => {
  outside("edit.db", (db) => db.exec(`CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE NOT NULL, n INTEGER, r REAL, note TEXT, b BLOB, loose, twice INTEGER GENERATED ALWAYS AS (n * 2) VIRTUAL);
    INSERT INTO t(name, n, r, note, b, loose) VALUES ('Kim', 1, 1.0, NULL, X'01', 5), ('it''s', 2, 0.1 + 0.2, 'x', NULL, 'txt'), ('long', NULL, NULL, printf('%.*c', 3000, 'y'), NULL, NULL)`));
  const id = await connect("edit.db");
  let page = await open(id, "t");
  assert.deepEqual(page.body.second.columns.map((one: any) => [one.title, Boolean(one.editable), Boolean(one.nullable)]), [
    ["id", true, false], ["name", true, false], ["n", true, true], ["r", true, true], ["note", true, true], ["b", false, false], ["loose", false, false], ["twice", false, false],
  ]);
  const inFile = (sql: string) => outside("edit.db", (db) => Object.values(db.prepare(sql).get()!));
  const asked = baton.asked.length;
  await baton.edit(page, 0, 1, "KIM");
  assert.deepEqual(inFile("SELECT name FROM t WHERE id = 1"), ["KIM"], "only the case differs");
  await baton.edit(await table(), 0, 2, "21");
  assert.deepEqual((await shown())[0], [1, "KIM", 21, 1, null, "0x01", "5", 42], "the server's own values are read again");
  assert.deepEqual(inFile("SELECT typeof(n), n FROM t WHERE id = 1"), ["integer", 21]);
  await baton.edit(await table(), 0, 3, "2.5");
  await baton.edit(await table(), 1, 3, "7");
  assert.deepEqual(inFile("SELECT typeof(r), r FROM t WHERE id = 2"), ["real", 7]);
  await baton.edit(await table(), 0, 4, "a 'note' \\ ;");
  assert.deepEqual(inFile("SELECT note FROM t WHERE id = 1"), ["a 'note' \\ ;"]);
  await baton.edit(await table(), 0, 4, null);
  assert.deepEqual(inFile("SELECT note FROM t WHERE id = 1"), [null]);
  await baton.edit(await table(), 1, 2, "");
  assert.deepEqual(inFile("SELECT n FROM t WHERE id = 2"), [null], "an empty number is NULL");
  // The key itself, and then the row goes on being found.
  await baton.edit(await table(), 1, 0, "20");
  await baton.edit(await table(), 1, 1, "moved");
  assert.deepEqual(inFile("SELECT name FROM t WHERE id = 20"), ["moved"]);
  assert.equal(baton.asked.length, asked, "nothing was asked");

  page = await table();
  await assert.rejects(baton.edit(page, 2, 4, "gone"), /too long to edit here/);
  outside("edit.db", (db) => db.exec("UPDATE t SET name = 'other' WHERE id = 1"));
  await assert.rejects(baton.edit(page, 0, 1, "mine"), /someone changed/);
  assert.deepEqual(inFile("SELECT name FROM t WHERE id = 1"), ["other"]);
  await baton.command("reloadTable", { tab: tableKey() });
  await table();
  await assert.rejects(baton.edit(page, 0, 1, "stale"), /reloaded meanwhile/);
  assert.deepEqual(inFile("SELECT count(*) FROM t WHERE name IN ('stale', 'mine')"), [0]);
  await assert.rejects(baton.edit(await table(), 0, 0, "20"), /UNIQUE constraint failed/);

  // The form has the values that cells can't take.
  await baton.command("editRow", { tab: tableKey(), row: 2 });
  const record = await baton.view("record", tableKey());
  assert.equal(record.banner.tone ?? "normal", "normal");
  assert.match(JSON.stringify(record.body.fields), /columns without a type can't be edited here/);
});

test("sqlite: tables without a key go by their rowid", async () => {
  outside("nokey.db", (db) => db.exec("CREATE TABLE t(a TEXT, b INTEGER); INSERT INTO t VALUES ('x', 1), ('x', 1), ('y', 2); CREATE TABLE w(a TEXT PRIMARY KEY, b) WITHOUT ROWID; INSERT INTO w VALUES ('k', 1)"));
  const id = await connect("nokey.db");
  const page = await open(id, "t");
  assert.deepEqual(await shown(), [[1, "x", 1], [2, "x", 1], [3, "y", 2]]);
  await baton.edit(page, 1, 1, "second");
  const rows = () => outside("nokey.db", (db) => db.prepare("SELECT rowid, a, b FROM t").all().map((one) => Object.values(one)));
  assert.deepEqual(rows(), [[1, "x", 1], [2, "second", 1], [3, "y", 2]]);
  // Its number was given to another row since.
  outside("nokey.db", (db) => db.exec("DELETE FROM t WHERE a = 'y'; INSERT INTO t VALUES ('new', 3)"));
  await assert.rejects(baton.command("deleteRow", { tab: tableKey(), row: 2 }), /changed or deleted/);
  assert.equal(rows().length, 3);
  await baton.command("deleteRow", { tab: tableKey(), row: 0 });
  assert.deepEqual(rows(), [[2, "second", 1], [3, "new", 3]]);

  await baton.command("addRow", { tab: tableKey() });
  await baton.command("saveRow", { tab: tableKey() }, { v1: "added", v2: "" });
  assert.deepEqual(rows().at(-1), [4, "added", null]);
  await baton.command("exportTable", { tab: tableKey() });
  assert.match((await exported()).text, /^a,b\n/, "it isn't exported");
  assert.deepEqual((await open(id, "w")).body.second.columns.map((one: any) => one.title), ["a", "b"]);
});

test("sqlite: structure and foreign keys", async () => {
  outside("keys.db", (db) => db.exec(`CREATE TABLE People(id INTEGER PRIMARY KEY, a TEXT, b TEXT, UNIQUE (a, b));
    CREATE TABLE pets(id INTEGER PRIMARY KEY, owner INT REFERENCES people ON DELETE CASCADE, a TEXT, b TEXT, FOREIGN KEY (a, b) REFERENCES People (a, b));
    CREATE INDEX of_owner ON pets(owner) WHERE owner > 0; CREATE TRIGGER tr AFTER INSERT ON pets BEGIN UPDATE People SET a = a; END;
    INSERT INTO People VALUES (1, 'x', 'y'), (2, 'z', 'w'); INSERT INTO pets VALUES (10, 1, 'x', 'y'), (11, 2, NULL, NULL), (12, 1, NULL, NULL)`));
  const id = await connect("keys.db");
  let page = await open(id, "pets", { structure: true });
  const sections = Object.fromEntries(page.body.first.second.sections.map((one: any) => [one.id, one.rows.map((row: any) => row.subtitle)]));
  assert.deepEqual(sections.constraints.sort(), ['FOREIGN KEY ("a", "b") REFERENCES "People" ("a", "b")', 'FOREIGN KEY ("owner") REFERENCES "People" ("id") ON DELETE CASCADE', 'PRIMARY KEY ("id")']);
  assert.equal(sections.indexes.length, 1);
  assert.equal(sections.triggers.length, 1);
  const create = page.body.second.text;
  const key = await openQuery(id);
  fine(await run(key, `DROP TABLE pets; ${create}`));
  assert.equal(outside("keys.db", (db) => db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE tbl_name = 'pets'").get()!.n), 3);
  await run(key, "INSERT INTO pets VALUES (10, 1, 'x', 'y'), (11, 2, NULL, NULL), (12, 1, NULL, NULL)");
  assert.match(said(await run(key, "INSERT INTO pets(owner) VALUES (99)")), /FOREIGN KEY constraint failed/, "they are checked");

  page = await open(id, "pets");
  const go = (label: string, row: any) => baton.command("followKey", row.menu.find((one: any) => one.label === label).args);
  await go("Go to People (owner)", page.body.second.rows[1]);
  assert.deepEqual(await shown(), [[2, "z", "w"]]);
  await baton.command("clearFilter", { tab: tableKey() });
  page = await table();
  assert.equal(page.body.second.rows[0].menu.filter((one: any) => /pets/.test(one.label)).length, 2);
  await baton.command("followKey", page.body.second.rows[0].menu.find((one: any) => one.command === "followKey" && /owner/.test(one.args.key)).args);
  assert.deepEqual((await shown()).map(([one]: any) => one), [10, 12]);
});

test("sqlite: exports a whole table to a file", async () => {
  outside("exp.db", (db) => db.exec(`CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, b BLOB, r REAL);
    WITH RECURSIVE r(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM r WHERE x < 60000) INSERT INTO t SELECT x, '이름 ' || x || CASE WHEN x % 1000 = 0 THEN ', "q"' || char(10) ELSE '' END, X'00FF', x / 4.0 FROM r`));
  const id = await connect("exp.db");
  await open(id, "t");
  await baton.command("exportTable", { tab: tableKey() });
  const { key, page, text } = await exported();
  assert.match(page.banner.text, /^shows the first \d+ rows; a file gets all of them$/);
  assert.ok(text.length <= 1_000_000);
  baton.saves = false;
  await baton.command("saveExport", { tab: key }, { format: "csv", header: true, bom: false });
  assert.equal((await exported()).page.toolbar[0].command, "makeExport", "canceled");
  baton.saves = true;

  const file = async (format: string): Promise<string> => {
    await baton.command("makeExport", { tab: key }, { format, header: true, bom: false });
    await exported();
    await baton.command("saveExport", { tab: key }, { format, header: true, bom: false });
    const done = await exported();
    assert.match(done.page.banner.text, /saved to t-/, JSON.stringify(done.page.banner));
    return saved(baton.asked.findLast((one) => one.method === "files.saveAs").name);
  };
  const rows = JSON.parse(await file("json"));
  assert.equal(rows.length, 60_000);
  assert.ok(rows.every((one: any, i: number) => one.id === i + 1 && one.r === (i + 1) / 4 && one.b === "0x00ff"));
  // The INSERT statements make the same table again.
  const sql = await file("sql");
  const same = outside("exp.db", (db) => {
    db.exec("CREATE TABLE copy AS SELECT * FROM t; DELETE FROM t");
    db.exec(sql);
    return db.prepare("SELECT (SELECT count(*) FROM t) AS n, (SELECT count(*) FROM (SELECT *, typeof(b), typeof(r) FROM t EXCEPT SELECT *, typeof(b), typeof(r) FROM copy)) AS other").get();
  });
  assert.deepEqual({ ...same }, { n: 60_000, other: 0 });
});

test("sqlite: stops what runs", { skip: !real }, async () => {
  const id = await connect("stop.db");
  const key = await openQuery(id);
  const endless = "WITH RECURSIVE r(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM r) SELECT max(x) FROM r";
  const stop = async (sql: string) => {
    await baton.command("run", { tab: key }, { sql });
    await sleep(200);
    await baton.command("stop", { tab: key });
    return settled(key);
  };
  assert.equal(said(await stop(endless)), "Stopped.");
  assert.deepEqual(cells(await run(key, "SELECT 1")), [[1]]);
  await run(key, "CREATE TABLE t(x); BEGIN; INSERT INTO t VALUES (1)");
  let page = await stop(endless);
  assert.match(page.banner.text, /a transaction is open/);
  // SQLite rolls all of it back when a change is stopped.
  page = await stop("INSERT INTO t WITH RECURSIVE r(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM r) SELECT x FROM r");
  assert.match(said(page), /Stopped\.\n\nThe transaction was rolled back/);
  assert.doesNotMatch(page.banner.text, /a transaction is open/);

  // A file that is only half written goes away.
  await run(key, "CREATE TABLE huge(x INTEGER PRIMARY KEY, t); INSERT INTO huge WITH RECURSIVE r(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM r WHERE x < 400000) SELECT x, 'some text' FROM r");
  await open(id, "huge");
  await baton.command("exportTable", { tab: tableKey() });
  const { key: tab } = await exported();
  const before = fs.readdirSync(dir).sort();
  await baton.command("saveExport", { tab }, { format: "csv", header: true, bom: false });
  await sleep(300);
  assert.equal((await baton.view("export", tab)).toolbar[0].command, "stopExport", "still saving");
  await baton.command("stopExport", { tab });
  assert.match((await exported()).page.banner.text, /No file was saved/);
  await sleep(200);
  assert.deepEqual(fs.readdirSync(dir).filter((one) => !/-(wal|shm|journal)$/.test(one)).sort(), before.filter((one) => !/-(wal|shm|journal)$/.test(one)));
  assert.equal(outside("stop.db", (db) => db.prepare("SELECT count(*) AS n FROM huge").get()!.n), 400_000);
  outside("stop.db", (db) => db.exec("DELETE FROM huge WHERE x > 10"));
});

test("sqlite: never opens more files than there can be", async () => {
  const id = await connect("many.db");
  await run(await openQuery(id), "CREATE TABLE t(a); INSERT INTO t VALUES (1)");
  for (let i = 0; i < 10; i++) assert.deepEqual(cells(await run(await openQuery(id), "SELECT a FROM t")), [[1]]);
  await baton.command("connect", { id });
});

test("sqlite: no mistakes in the code", () => {
  // Those that commands throw are logged, too.
  assert.deepEqual(baton.logs.filter((one) => /TypeError|ReferenceError|is not a function|undefined/.test(one)), []);
});
