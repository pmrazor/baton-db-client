// The built extension in Baton's helper process, against a real MySQL server that is made for the test.
// BATON_EXT_HOST: the path of baton-ext-host. MYSQL_BIN: a folder with mysqld.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { Baton } from "./baton.ts";

const { BATON_EXT_HOST: host, MYSQL_BIN: bin } = process.env;
if (!host || !bin) throw new Error("Set BATON_EXT_HOST and MYSQL_BIN");

const PORT = await new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, "localhost", () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "db-client-my-"));
const data = path.join(dir, "data");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let server: ReturnType<typeof spawn>;
let baton: Baton;

const profile = (id: string, more: object = {}) => ({
  id, name: id, kind: "mysql", host: "localhost", port: PORT, user: "root", database: "", tls: "auto", ca: "", servername: "", readOnly: false, ...more,
});

async function until<T>(get: () => Promise<T | false | undefined | null>, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await get();
    if (value) return value;
    assert.equal(baton?.stopped ?? null, null);
    await sleep(25);
  }
  throw new Error(`waited too long for ${what}`);
}

const query = (key: string) => {
  const { params } = baton.opened.find((one) => one.view === "query" && one.key === key);
  return baton.view("query", key, params);
};
/** What is shown of the last statement; with several, the list of them is beside it. */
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
const cells = (page: any) => results(page).rows.map((row: any) => row.cells);
/** The text of an error or of what was done. */
const said = (page: any) => results(page).text ?? results(page).second?.text ?? JSON.stringify(results(page));

before(async () => {
  execFileSync(path.join(bin, "mysqld"), ["--no-defaults", "--initialize-insecure", `--datadir=${data}`, `--basedir=${path.dirname(bin)}`], { stdio: "ignore" });
  server = spawn(path.join(bin, "mysqld"), [
    "--no-defaults", `--datadir=${data}`, `--basedir=${path.dirname(bin)}`, `--port=${PORT}`, "--bind-address=127.0.0.1,::1", `--socket=${path.join(dir, "s.sock")}`,
    "--mysqlx=OFF", "--mysql-native-password=ON", "--skip-log-bin", "--innodb-fast-shutdown=2", `--pid-file=${path.join(dir, "pid")}`, `--log-error=${path.join(dir, "error.log")}`, `--tmpdir=${dir}`,
  ], { stdio: "ignore" });
  await until(async () => new Promise<boolean>((resolve) => {
    const probe = net.connect(PORT, "127.0.0.1", () => {
      probe.destroy();
      resolve(true);
    }).on("error", () => resolve(false));
  }), "the server", 60_000);

  const ca = fs.readFileSync(path.join(data, "ca.pem"), "utf8");
  // The name in the certificate that MySQL makes for itself.
  const cn = /CN\s*=\s*(.+)/.exec(execFileSync("openssl", ["x509", "-noout", "-subject", "-in", path.join(data, "server-cert.pem")], { encoding: "utf8" }))![1].trim();
  baton = new Baton(host, fs.readFileSync(new URL("../extension/main.js", import.meta.url), "utf8"));
  baton.storage.set("connections", [
    profile("root"), profile("sha2", { user: "sha2" }), profile("sha2tls", { user: "sha2", tls: "noverify" }), profile("native", { user: "native", database: "shop" }),
    profile("tlsonly", { user: "tlsonly" }), profile("tlsca", { user: "tlsonly", tls: "on", ca, servername: cn }), profile("tlsbad", { user: "tlsonly", tls: "on" }),
    profile("ro", { user: "ro", database: "shop", readOnly: true }), profile("wrong", { user: "sha2" }), profile("nopw", { user: "native" }), profile("shop", { database: "shop" }),
  ]);
  for (const id of ["sha2", "sha2tls", "wrong"]) baton.secrets.set(`password-${id}`, id === "wrong" ? "nope" : "pässword");
  for (const id of ["native", "ro"]) baton.secrets.set(`password-${id}`, "an other pw");
  for (const id of ["tlsonly", "tlsca", "tlsbad"]) baton.secrets.set(`password-${id}`, "tls pw");
  baton.start();
  await sleep(500);

  const key = await openQuery("root");
  const page = await run(key, `
    CREATE USER sha2 IDENTIFIED WITH caching_sha2_password BY 'pässword';
    CREATE USER native IDENTIFIED WITH mysql_native_password BY 'an other pw';
    CREATE USER tlsonly IDENTIFIED BY 'tls pw' REQUIRE SSL;
    CREATE USER ro IDENTIFIED BY 'an other pw';
    GRANT ALL ON *.* TO sha2, native, tlsonly, ro;
    CREATE DATABASE shop;
    CREATE TABLE shop.people (id int AUTO_INCREMENT PRIMARY KEY, name varchar(50) NOT NULL, note text, born date);
    INSERT INTO shop.people (name, note, born) VALUES ('김바톤', 'it''s', '2001-02-03'), ('b', NULL, NULL);
  `);
  assert.ok(!JSON.stringify(page.body.second).includes("circle-x"), JSON.stringify(page.body.second));
});

after(async () => {
  baton?.end();
  // Its files go only once it has stopped; without them it would spin.
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    const timer = setTimeout(() => server.kill("SIGKILL"), 20_000);
    await exited;
    clearTimeout(timer);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const whoAmI = async (id: string) => said(await run(await openQuery(id), "SELECT CURRENT_USER() AS who, (SELECT VARIABLE_VALUE FROM performance_schema.session_status WHERE VARIABLE_NAME = 'Ssl_cipher') AS cipher")) as string;
async function firstRow(id: string, sql: string) {
  const page = await run(await openQuery(id), sql);
  if (!results(page).rows) throw new Error(`${id}: ${said(page)}`);
  return cells(page)[0];
}

test("mysql: logs in every way", async () => {
  // caching_sha2_password without TLS: the password goes encrypted with the server's RSA key.
  assert.deepEqual(await firstRow("sha2", "SELECT CURRENT_USER()"), ["sha2@%"]);
  // Then the server has it cached.
  assert.deepEqual(await firstRow("sha2", "SELECT CURRENT_USER()"), ["sha2@%"]);
  await run(await openQuery("root"), "FLUSH PRIVILEGES");
  // Over TLS, the whole password as it is.
  const [who, cipher] = await firstRow("sha2tls", "SELECT CURRENT_USER(), (SELECT VARIABLE_VALUE FROM performance_schema.session_status WHERE VARIABLE_NAME = 'Ssl_cipher')");
  assert.equal(who, "sha2@%");
  assert.match(cipher, /\w/);
  assert.deepEqual(await firstRow("native", "SELECT CURRENT_USER(), DATABASE()"), ["native@%", "shop"]);
  assert.match(await whoAmI("tlsonly"), /1045|Access denied/, "REQUIRE SSL without TLS");
  assert.deepEqual((await firstRow("tlsca", "SELECT CURRENT_USER()")), ["tlsonly@%"]);
  assert.match(await whoAmI("tlsbad"), /certificate|self.signed|unable to verify/i);
  assert.match(await whoAmI("wrong"), /1045|Access denied/);
  // No saved password: Baton asks, once.
  baton.password = null;
  const asked = baton.asked.length;
  assert.match(await whoAmI("nopw"), /needs a password/);
  assert.equal(baton.asked.at(-1).method, "secrets.ask");
  assert.equal(baton.asked.length, asked + 1);
  baton.password = "an other pw";
  assert.deepEqual(await firstRow("nopw", "SELECT CURRENT_USER()"), ["native@%"]);
});

test("mysql: shows values of all types", async () => {
  const key = await openQuery("shop");
  const page = await run(key, `
    CREATE TABLE kinds (i int, big bigint unsigned, d decimal(30,10), f float, g double, b bit(10), t tinyint(1), v varchar(20), x text, j json, dt date,
      ts datetime(6), tm time, y year, e enum('a','b'), s set('x','y'), bl blob, bi binary(3), vb varbinary(10), p point);
    INSERT INTO kinds VALUES (-1, 18446744073709551615, 1.50, 1.25, 0.1, b'1000000001', 1, '김 🎉', 'it''s \\\\ ok', '{"a": [1, 2]}', '2026-01-02',
      '2026-01-02 03:04:05.123456', '-12:34:56', 2026, 'b', 'x,y', X'00ff', 'ab', X'', ST_GeomFromText('POINT(1 2)'));
    INSERT INTO kinds (i) VALUES (NULL);
    SELECT * FROM kinds`);
  const [first, second] = cells(page);
  assert.deepEqual(first.slice(0, 19), [-1, "18446744073709551615", "1.5000000000", 1.25, 0.1, 513, 1, "김 🎉", "it's \\ ok", '{"a": [1, 2]}', "2026-01-02", "2026-01-02 03:04:05.123456", "-12:34:56", 2026, "b", "x,y", "0x00ff", "0x616200", "0x"]);
  assert.match(first[19], /^0x[0-9a-f]{50}$/);
  assert.deepEqual(second, new Array(20).fill(null));
  assert.equal(results(page).columns[2].align, "right");
});

test("mysql: loads pages and gives up the rest quickly", async () => {
  const key = await openQuery("shop");
  await run(key, "SET SESSION cte_max_recursion_depth = 10000000");
  let page = await run(key, "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200) SELECT i, REPEAT('x', 10) AS pad FROM n");
  assert.equal(cells(page).length, 500);
  assert.match(page.banner.text, /500\+ rows/);
  await baton.command("more", { tab: key });
  await baton.command("more", { tab: key });
  page = await settled(key);
  assert.deepEqual(cells(page).map((row: any) => row[0]), Array.from({ length: 1200 }, (_, i) => i + 1));
  // Many more rows than are read: the next statement doesn't wait for all of them.
  page = await run(key, "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000000) SELECT i, REPEAT('y', 200) AS pad FROM n");
  assert.equal(cells(page).length, 500);
  const started = Date.now();
  page = await run(key, "SELECT 42");
  assert.deepEqual(cells(page), [[42]]);
  assert.ok(Date.now() - started < 5_000, `${Date.now() - started} ms`);
});

test("mysql: errors, warnings, transactions and stopping", async () => {
  const key = await openQuery("shop");
  let page = await run(key, "SELEC 1");
  assert.match(said(page), /ERROR 1064: You have an error in your SQL syntax[^]*SQLSTATE 42000/);
  page = await run(key, "CREATE TABLE tx (a int, s varchar(3)); INSERT IGNORE INTO tx VALUES (1, 'abcdef')");
  assert.match(JSON.stringify(results(page)), /WARNING 1265: Data truncated for column 's'/);
  page = await run(key, "START TRANSACTION; UPDATE tx SET a = 2");
  assert.match(page.banner.text, /a transaction is open/);
  assert.deepEqual(page.toolbar.map((one: any) => one.command).slice(-2), ["endTransaction", "endTransaction"]);
  const other = await openQuery("shop");
  assert.deepEqual(cells(await run(other, "SELECT a FROM tx")), [[1]]);
  await baton.command("endTransaction", { tab: key, sql: "COMMIT" });
  assert.deepEqual(cells(await run(other, "SELECT a FROM tx")), [[2]]);
  // A procedure with its own BEGIN and END, and CALL with two results; only the first is shown.
  page = await run(key, "DELIMITER //\nCREATE PROCEDURE two() BEGIN SELECT 1 AS one; SELECT 2 AS two; END//\nDELIMITER ;\nCALL two()");
  assert.deepEqual(cells(page), [[1]]);
  assert.deepEqual(cells(await run(key, "SELECT 'next'")), [["next"]]);
  // Stop.
  await baton.command("run", { tab: key }, { sql: "SELECT SLEEP(20)" });
  await sleep(300);
  const started = Date.now();
  await baton.command("stop", { tab: key });
  page = await settled(key);
  assert.ok(Date.now() - started < 5_000);
  // SLEEP that is killed gives 1 rather than an error.
  assert.match(JSON.stringify(results(page)), /Stopped|"cells":\[1\]/);
  assert.deepEqual(cells(await run(key, "SELECT 'after'")), [["after"]]);
});

test("mysql: a read-only connection refuses all changes", async () => {
  const key = await openQuery("ro");
  for (const sql of ["CREATE TABLE nope (a int)", "INSERT INTO people (name) VALUES ('x')", "DROP TABLE people"]) {
    assert.match(said(await run(key, sql)), /1792|READ ONLY/i, sql);
  }
  assert.match(said(await run(key, "SET SESSION TRANSACTION READ WRITE")), /read-only connection/);
  assert.deepEqual(cells(await run(key, "SELECT COUNT(*) FROM people")), [[2]]);
});

/** The table tab that was opened last, when it has loaded. */
const table = (key = baton.opened.findLast((one) => one.view === "table").key) => until(async () => {
  const page = await baton.view("table", key, baton.opened.find((one) => one.key === key).params);
  return page.toolbar[0].command !== "stopTable" && page;
}, "the table");
const tableKey = () => baton.opened.findLast((one) => one.view === "table").key;
const open = async (name: string, more: object = {}, connection = "shop") => {
  await baton.command("openTable", { connection, database: "shop", schema: "shop", name, ...more });
  return table();
};
const typed = (page: any) => Object.fromEntries(page.body.fields.flatMap((one: any) => one.fields ?? [one]).filter((one: any) => one.id).map((one: any) => [one.id, one.value]));

test("mysql: the tree, filters and edits", async () => {
  const key = await openQuery("shop");
  await run(key, `
    CREATE TABLE goods (id int PRIMARY KEY, name varchar(40), price decimal(10,2), tag varchar(20) DEFAULT 'new', made timestamp DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO goods (id, name, price) VALUES (1, '50%_off\\\\', 1.50), (2, 'Plain', 2), (3, 'plain', NULL);
    CREATE TABLE keyed (id binary(2) PRIMARY KEY, v varchar(10), raw blob); INSERT INTO keyed VALUES (X'00ff', 'a', X'01'), (X'0100', 'b', NULL)`);
  await baton.command("connect", { id: "shop" });
  const tree = await until(async () => (await baton.view("connections")).body.sections[0].rows.find((row: any) => row.id === "shop" && row.children?.[0]?.children), "the tree");
  const shop = tree.children.find((one: any) => one.title === "shop");
  assert.equal(shop.collapsed, false, "the connection's database is open");
  assert.ok(shop.children.some((one: any) => one.title === "goods"));
  assert.match(tree.tooltip, /MySQL 8\./);

  let page = await open("goods");
  assert.deepEqual(page.body.second.rows.map((row: any) => row.cells.slice(0, 3)), [[1, "50%_off\\", "1.50"], [2, "Plain", "2.00"], [3, "plain", null]]);
  await baton.command("filterRows", { tab: tableKey() }, { column: "name", operator: "contains", value: "50%_OFF\\", where: "", order: "", descending: false });
  page = await table();
  assert.deepEqual(page.body.second.rows.map((row: any) => row.cells[0]), [1], "LIKE's special characters are found as they are, in any case");
  await baton.command("filterRows", { tab: tableKey() }, { column: "name", operator: "=", value: "plain", where: "", order: "price", descending: true });
  page = await table();
  assert.deepEqual(page.body.second.rows.map((row: any) => row.cells[0]), [2, 3]);
  await baton.command("clearFilter", { tab: tableKey() });
  page = await table();

  // An edit changes only what was typed, and checks that the old value is still there, case and all.
  await baton.command("editRow", { tab: tableKey(), row: 1 });
  let record = await baton.view("record", tableKey());
  await baton.command("saveRow", { tab: tableKey() }, { ...typed(record), v1: "it's \\ new" });
  assert.match(baton.asked.at(-1).text, /UPDATE `shop`\.`goods`\nSET `name` = _utf8mb4 X'[0-9a-f]+'\nWHERE `id` = '2'\n {2}AND CAST\(`name` AS CHAR CHARACTER SET utf8mb4\) COLLATE utf8mb4_bin = 'Plain'/);
  assert.deepEqual(cells(await run(key, "SELECT name FROM goods WHERE id = 2")), [["it's \\ new"]]);
  await baton.command("editRow", { tab: tableKey(), row: 2 });
  record = await baton.view("record", tableKey());
  await run(key, "UPDATE goods SET name = 'PLAIN' WHERE id = 3");
  await baton.command("saveRow", { tab: tableKey() }, { ...typed(record), v1: "mine" });
  assert.match((await baton.view("record", tableKey())).banner.text, /Nothing was changed/);

  // A new row gets the defaults; then it is deleted.
  await baton.command("addRow", { tab: tableKey() });
  await baton.command("saveRow", { tab: tableKey() }, { ...typed(await baton.view("record", tableKey())), v0: "9" });
  assert.deepEqual(cells(await run(key, "SELECT id, tag, made IS NOT NULL FROM goods WHERE id = 9")), [[9, "new", 1]]);
  page = await table();
  await baton.command("deleteRow", { tab: tableKey(), row: page.body.second.rows.findIndex((row: any) => row.cells[0] === 9) });
  assert.deepEqual(cells(await run(key, "SELECT COUNT(*) FROM goods WHERE id = 9")), [[0]]);

  // Bytes as the key: found again by their hex; they can't be typed.
  page = await open("keyed");
  assert.deepEqual(page.body.second.rows.map((row: any) => row.cells), [["0x00ff", "a", "0x01"], ["0x0100", "b", null]]);
  await baton.command("editRow", { tab: tableKey(), row: 0 });
  record = await baton.view("record", tableKey());
  assert.match(JSON.stringify(record.body.fields), /bytes and columns without a type can't be edited here/);
  await baton.command("saveRow", { tab: tableKey() }, { ...typed(record), v1: "z" });
  assert.deepEqual(cells(await run(key, "SELECT HEX(id), v FROM keyed ORDER BY id")), [["00FF", "z"], ["0100", "b"]]);
});

test("mysql: edits cells", async () => {
  const key = await openQuery("shop");
  await run(key, "CREATE TABLE cells (id int PRIMARY KEY, name varchar(20) NOT NULL, n decimal(6,2), b varbinary(4), born date); INSERT INTO cells VALUES (1, 'Kim', 1.5, X'01', '2020-01-02')");
  const page = await open("cells");
  assert.deepEqual(page.body.second.columns.map((one: any) => Boolean(one.editable)), [true, true, true, false, true]);
  await baton.edit(page, 0, 1, "KIM \\ it's");
  await baton.edit(await table(), 0, 2, "2");
  await baton.edit(await table(), 0, 4, null);
  assert.deepEqual((await table()).body.second.rows[0].cells, [1, "KIM \\ it's", "2.00", "0x01", null]);
  assert.deepEqual(cells(await run(key, "SELECT name, n, born FROM cells")), [["KIM \\ it's", "2.00", null]]);
  await run(key, "UPDATE cells SET name = 'theirs'");
  await assert.rejects(baton.edit(await table(), 0, 1, "mine"), /someone changed/);
});

test("mysql: structure, foreign keys and exports", async () => {
  const key = await openQuery("shop");
  await run(key, `
    CREATE TABLE parent (a int, b varchar(5), name varchar(20), PRIMARY KEY (a, b), UNIQUE KEY named (name), CHECK (a > 0));
    CREATE TABLE child (id int PRIMARY KEY, pa int, pb varchar(5), \`odd\`\`name\` text, KEY low ((lower(pb))),
      CONSTRAINT up FOREIGN KEY (pa, pb) REFERENCES parent (a, b) ON DELETE CASCADE);
    CREATE TRIGGER stamp BEFORE INSERT ON child FOR EACH ROW BEGIN IF NEW.pb IS NULL THEN SET NEW.pb = 'x'; END IF; END;
    INSERT INTO parent VALUES (1, 'x''s', 'one'), (2, 'y', 'two'); INSERT INTO child (id, pa, pb) VALUES (10, 1, 'x''s'), (11, 1, 'x''s'), (12, 2, 'y')`);
  let page = await open("child", { structure: true });
  const sections = Object.fromEntries(page.body.first.second.sections.map((one: any) => [one.id, one.rows.map((row: any) => row.subtitle)]));
  assert.deepEqual(sections.constraints, ["PRIMARY KEY (`id`)", "FOREIGN KEY (`pa`, `pb`) REFERENCES `shop`.`parent` (`a`, `b`) ON DELETE CASCADE"]);
  assert.ok(sections.indexes.some((one: string) => /lower/.test(one)));
  assert.match(sections.triggers[0], /BEFORE INSERT ON `shop`\.`child` FOR EACH ROW BEGIN IF/);
  const create = page.body.second.text;
  assert.match(create, /^CREATE TABLE `child`/);
  // It makes the same table again, trigger and all.
  await run(key, "DROP TABLE child");
  const remade = await run(key, create);
  assert.ok(!JSON.stringify(remade.body.second).includes("circle-x"), JSON.stringify(remade.body.second));
  await run(key, "INSERT INTO child (id, pa, pb) VALUES (10, 1, 'x''s'), (11, 1, 'x''s'), (12, 2, 'y')");

  page = await open("parent", { structure: true });
  assert.match(JSON.stringify(page.body.first.second), /CHECK \(\(`a` > 0\)\)/);
  assert.match(JSON.stringify(page.body.first.second), /"title":"shop.child"/);

  page = await open("child", { structure: false });
  const menu = page.body.second.rows[0].menu.map((one: any) => one.label);
  assert.ok(menu.includes("Go to parent (pa, pb)"), menu.join());
  await baton.command("followKey", page.body.second.rows[0].menu.find((one: any) => one.label === "Go to parent (pa, pb)").args);
  page = await table();
  assert.deepEqual(page.body.second.rows.map((row: any) => row.cells), [[1, "x's", "one"]]);
  await baton.command("followKey", page.body.second.rows[0].menu.find((one: any) => one.label === "Rows of child that refer to it").args);
  page = await table();
  assert.deepEqual(page.body.second.rows.map((row: any) => row.cells[0]), [10, 11]);

  // INSERT statements make the same rows again, bytes and backslashes too.
  await run(key, "CREATE TABLE dump (id int PRIMARY KEY, t text, b varbinary(4), j json, n decimal(5,2)); INSERT INTO dump VALUES (1, 'a\\\\b''c', X'00ff', '{\"k\": 1}', 1.5), (2, NULL, NULL, NULL, NULL)");
  await open("dump");
  await baton.command("exportTable", { tab: tableKey() });
  const exportKey = baton.opened.findLast((one) => one.view === "export").key;
  await baton.command("makeExport", { tab: exportKey }, { format: "sql", header: true, bom: false });
  const text = await until(async () => {
    const view = await baton.view("export", exportKey);
    return view.body.second?.type === "code" && view.body.second.text;
  }, "the export");
  assert.match(text, /^INSERT INTO `shop`\.`dump` \(`id`, `t`, `b`, `j`, `n`\) VALUES\n {2}\(1, _utf8mb4 X'615c622763', 0x00ff, '\{"k": 1\}', 1\.50\),\n {2}\(2, NULL, NULL, NULL, NULL\);\n$/);
  const before = JSON.stringify(cells(await run(key, "SELECT id, t, HEX(b), j, n FROM dump ORDER BY id")));
  await run(key, `DELETE FROM dump; ${text}`);
  assert.equal(JSON.stringify(cells(await run(key, "SELECT id, t, HEX(b), j, n FROM dump ORDER BY id"))), before);
});

test("mysql: completes names of the database", async () => {
  const key = await openQuery("shop");
  await run(key, "CREATE TABLE `Order Items` (`item id` int, qty int)");
  await baton.command("connect", { id: "shop" });
  await until(async () => (await baton.view("connections")).body.sections[0].rows.find((row: any) => row.id === "shop")?.children?.[0]?.children?.some((one: any) => one.title === "Order Items"), "the table");
  const { params } = baton.opened.find((one) => one.key === key);
  const offered = await baton.complete(key, params, "SELECT * FROM `Order Items` o WHERE o.");
  assert.deepEqual(offered.map((one: any) => one.insert), ["`item id`", "qty"]);
});

test("mysql: the form switches the kind and reads addresses", async () => {
  await baton.command("addConnection");
  const key = baton.opened.findLast((one) => one.view === "connection").key;
  const values = async () => typed(await baton.view("connection", key));
  let form = await values();
  assert.deepEqual([form.kind, form.port, form.user, form.database], ["postgres", "5432", "postgres", "postgres"]);
  await baton.command("connectionKind", { id: key }, { ...form, kind: "mysql" });
  form = await values();
  assert.deepEqual([form.kind, form.port, form.user, form.database], ["mysql", "3306", "root", ""]);
  // What was typed stays.
  await baton.command("connectionKind", { id: key }, { ...form, kind: "postgres", user: "me", port: "6000" });
  form = await values();
  assert.deepEqual([form.port, form.user], ["6000", "me"]);
  await baton.command("saveConnection", { id: key }, { ...form, url: `mysql://shopper:p%40ss@localhost:${PORT}/shop?ssl-mode=REQUIRED` });
  const saved = baton.storage.get("connections").find((one: any) => one.id === key);
  assert.deepEqual([saved.kind, saved.user, saved.port, saved.database, saved.tls], ["mysql", "shopper", PORT, "shop", "noverify"]);
  assert.equal(baton.secrets.get(`password-${key}`), "p@ss");
  await baton.command("testConnection", { id: key }, { ...(await values()), url: "" });
  assert.match((await baton.view("connection", key)).banner.text, /1045|Access denied/);
  baton.secrets.set(`password-${key}`, "pässword");
  await baton.command("testConnection", { id: key }, { ...(await values()), user: "sha2", url: "" });
  assert.match((await baton.view("connection", key)).banner.text, /^Connected to MySQL 8\.4\.\d+ \(\d+ ms\)\.$/);
});

test("mysql: no mistakes in the code", () => {
  assert.deepEqual(baton.logs.filter((text) => /TypeError|ReferenceError|RangeError|undefined|not in this test/.test(text)), []);
});
