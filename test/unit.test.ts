import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import { md5Password, saltedPassword, Scram } from "../src/auth.ts";
import { complete } from "../src/complete.ts";
import { dialects } from "../src/dialect.ts";
import { condition, deleteSql, insertSql, typedValue, updateSql } from "../src/edit.ts";
import { encryptedPassword, nativePassword, readPublicKey, rsaEncrypt, sha2Password } from "../src/mysql-auth.ts";
import { fileName, type Format, utf8Length, writerFor } from "../src/formats.ts";
import type { Database } from "../src/schema.ts";
import { controlsTransaction, danger, mayHoldPassword, onlyReads, splitSql, statementAt, tableOf } from "../src/sql.ts";

const pg = dialects.postgres;
const my = dialects.mysql;
const quoteValue = pg.quoteValue;

const texts = (sql: string) => splitSql(sql).map((one) => one.text);
const one = (sql: string) => splitSql(sql)[0];

test("splits at semicolons only", () => {
  assert.deepEqual(texts("select 1; select 2 ;\n;; -- end;\n"), ["select 1", "select 2"]);
  assert.deepEqual(texts(`select ';', "a;""b", 'it''s;' ; x`), [`select ';', "a;""b", 'it''s;'`, "x"]);
  assert.deepEqual(texts(String.raw`select E'\';' ; select '\'; x`), [String.raw`select E'\';'`, String.raw`select '\'`, "x"]);
  assert.deepEqual(texts("/* a; /* b; */ c; */ select 1 /* ; */; x"), ["select 1", "x"]);
  assert.deepEqual(texts("do $$ begin; end $$; do $a$ $$;$b$ $a$; select a$b$c; x"), ["do $$ begin; end $$", "do $a$ $$;$b$ $a$", "select a$b$c", "x"]);
  assert.deepEqual(texts("create rule r as on insert to t do (select 1; select 2); x"), ["create rule r as on insert to t do (select 1; select 2)", "x"]);
  const atomic = "create function f() returns int begin atomic select 1; select case when true then 1 end; end";
  assert.deepEqual(texts(`${atomic}; x`), [atomic, "x"]);
  assert.deepEqual(texts("select '열려; 있는"), ["select '열려; 있는"]);
  assert.equal(splitSql("  -- c\n select 1")[0].start, 8);
});

test("splits long SQL quickly", () => {
  const sql = `insert into t values ('${"x".repeat(500_000)}');`.repeat(2) + "select 1;".repeat(20_000);
  const started = Date.now();
  assert.equal(splitSql(sql).length, 20_002);
  assert.ok(Date.now() - started < 1000);
});

test("knows risky statements", () => {
  assert.equal(danger(one("delete from t")), "all-rows");
  assert.equal(danger(one("update t set a = 'where'")), "all-rows");
  assert.equal(danger(one("with a as (select 1) delete from t")), "all-rows");
  assert.equal(danger(one("explain analyze delete from t")), "all-rows");
  assert.equal(danger(one("truncate t")), "drop");
  assert.equal(danger(one("alter table t drop column a")), "drop");
  for (const sql of ["delete from t where a", "explain delete from t", "with a as (select 1) select * from a for no key update", "select 'drop'", "insert into t values (1) on conflict do update set a = 1"]) {
    assert.equal(danger(one(sql)), null, sql);
  }
});

test("knows what only reads", () => {
  for (const sql of ["select 1", "(select 1)", "with a as (select 1) table a", "show all"]) assert.ok(onlyReads(one(sql)), sql);
  for (const sql of ["with a as (delete from t returning *) select * from a", "select 1 into t", "select * from t for update", "insert into t values (1) returning *"]) {
    assert.ok(!onlyReads(one(sql)), sql);
  }
  for (const sql of ["begin", "commit", "set transaction read write", "set session characteristics as transaction read write"]) assert.ok(controlsTransaction(one(sql)), sql);
  assert.ok(mayHoldPassword("alter user a with password 'x'"));
  assert.ok(!mayHoldPassword("select password from users"));
});

test("computes the same as OpenSSL", async () => {
  for (let i = 0; i < 40; i++) {
    const password = crypto.randomBytes(i * 3).toString("base64") + (i % 2 ? "비밀" : "");
    const salt = crypto.randomBytes(16);
    const expected = crypto.pbkdf2Sync(password, salt, 1 + i * 7, 32, "sha256");
    assert.deepEqual(Buffer.from(await saltedPassword(password, salt, 1 + i * 7)), expected);
  }
  const md5 = (data: crypto.BinaryLike) => crypto.createHash("md5").update(data).digest("hex");
  const salt = crypto.randomBytes(4);
  assert.equal(md5Password("me", "pw", salt), `md5${md5(Buffer.concat([Buffer.from(md5("pwme")), salt]))}`);
});

test("logs in like the example of RFC 7677", async () => {
  // The user is in the example but not in what we send, so the signatures differ; the messages' form is what counts.
  const scram = new Scram("pencil", "rOprNGfwEbeRWgbNEkqO");
  assert.equal(scram.first(), "n,,n=,r=rOprNGfwEbeRWgbNEkqO");
  const answer = await scram.final("r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096");
  assert.match(answer, /^c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj\)hNlF\$k0,p=[\w+/]{43}=$/);
  assert.ok(!scram.verify("v=AAAA"));
  await assert.rejects(new Scram("x", "abc").final("r=other,s=AAAA,i=4096"));
  await assert.rejects(new Scram("x", "abc").final("r=abcd,s=AAAA,i=999999999"));
});

test("finds the statement at the cursor", () => {
  const sql = "select 1; select 2;\n\n-- about three\nselect 3 ;  \n";
  const statements = splitSql(sql);
  const at = (cursor: number) => statementAt(statements, sql, cursor)?.text;
  assert.equal(at(0), "select 1");
  assert.equal(at(9), "select 1");
  assert.equal(at(10), "select 2");
  assert.equal(at(19), "select 2");
  assert.equal(at(20), "select 3");
  assert.equal(at(sql.indexOf("about")), "select 3");
  assert.equal(at(sql.length), "select 3");
  assert.equal(statementAt([], "", 0), undefined);
  assert.equal(statementAt(splitSql("\n\n select 1"), "\n\n select 1", 0)?.text, "select 1");
});

const relation = (name: string, columns: string[], kind = "r") => ({
  oid: name, name, kind, rows: 0, columns: columns.map((column) => ({ name: column, type: "int", notNull: false, primary: false })),
});
const shop: Database = {
  version: "17", home: "public", others: [], cut: false,
  schemas: [
    { name: "public", relations: [relation("users", ["id", "name", "Big Name", "order"]), relation("orders", ["id", "user_id", "total"])] },
    { name: "audit", relations: [relation("logs", ["at", "what"])] },
  ],
};
/** What is offered at `|`. */
const offer = (marked: string) => complete(marked.replace("|", ""), marked.indexOf("|"), shop);
const labels = (marked: string, kind: string) => (offer(marked) ?? []).filter((one) => one.kind === kind).map((one) => one.label);
const inserts = (marked: string, kind: string) => (offer(marked) ?? []).filter((one) => one.kind === kind).map((one) => one.insert);

test("completes tables where a table goes", () => {
  for (const sql of ["select * from |", "select * from us|", "update |", "insert into o|", "select * from users u join |", "delete from |"]) {
    assert.deepEqual(labels(sql, "table"), ["users", "orders", "logs"], sql);
    assert.deepEqual(labels(sql, "column"), [], sql);
  }
  assert.deepEqual(inserts("select * from |", "table"), ["users", "orders", "audit.logs"]);
  assert.deepEqual(inserts("select * from audit.|", "table"), ["logs"]);
  assert.deepEqual(labels("with big as (select 1) select * from |", "table"), ["big", "users", "orders", "logs"]);
});

test("completes columns of the tables that are used", () => {
  const users = ["id", "name", "Big Name", "order"];
  assert.deepEqual(labels("select | from users", "column"), users);
  assert.deepEqual(labels("select na| from users where 1 = 1", "column"), users);
  assert.deepEqual(inserts("select | from users", "column"), ["id", "name", '"Big Name"', '"order"']);
  assert.deepEqual(labels("select u.| from users as u", "column"), users);
  assert.deepEqual(labels("select u.na| from users u, orders o", "column"), users);
  assert.deepEqual(labels("select * from users u, orders o where o.|", "column"), ["id", "user_id", "total"]);
  assert.deepEqual(labels("select * from users u left join orders o on o.|", "column"), ["id", "user_id", "total"]);
  assert.deepEqual(labels("select * from audit.logs where |", "column"), ["at", "what"]);
  assert.deepEqual(labels("select audit.logs.| from audit.logs", "column"), ["at", "what"]);
  assert.deepEqual(labels("insert into orders (|", "column"), ["id", "user_id", "total"]);
  assert.deepEqual(labels("update users set |", "column"), users);
  assert.deepEqual(labels('select * from "users" where |', "column"), users);
  const both = inserts("select | from users u join orders o on true", "column");
  assert.deepEqual([both[0], both[1], both[4]], ["u.id", "name", "o.id"]);
  assert.deepEqual(labels("select 1 from users; select | from orders", "column"), ["id", "user_id", "total"]);
  assert.deepEqual(labels("select 1 from users; |", "column"), []);
  assert.deepEqual(labels("select * from generate_series(1, 2), users where |", "column"), users);
  assert.deepEqual(labels("select * from (select * from orders) x where x.|", "column"), []);
});

test("offers nothing in strings and comments, and keywords in the user's case", () => {
  for (const sql of ["select 'us|", "select 'us|'", "select 1 -- us|", "/* us| */", 'select "us|', "do $$ us| $$", "select '|"]) assert.equal(offer(sql), null, sql);
  assert.ok(labels("select 'a' |", "keyword").includes("from"));
  assert.ok(labels("SELECT * |", "keyword").includes("LEFT JOIN"));
  assert.ok(labels("|", "keyword").includes("SELECT"));
  assert.ok(labels("sel|", "keyword").includes("select"));
});

test("writes SQL for rows", () => {
  assert.equal(quoteValue("it's"), "'it''s'");
  assert.equal(quoteValue("\\'; drop"), "E'\\\\''; drop'");
  assert.equal(quoteValue(null), "NULL");
  assert.equal(condition(pg, 'a"b', "contains", "5%_\\"), `"a""b"::text ILIKE E'%5\\\\%\\\\_\\\\\\\\%'`);
  assert.equal(condition(pg, "a", "is null", "x"), '"a" IS NULL');
  assert.equal(
    updateSql(pg, '"s"."t"', [{ column: "a", before: "1", after: null }, { column: "b", before: null, after: "x" }], [["id", "7"], ["k", "v"]]),
    `UPDATE "s"."t"\nSET "a" = NULL,\n    "b" = 'x'\nWHERE "id" = '7' AND "k" = 'v'\n  AND format('%s', "a") = '1'\n  AND "b" IS NULL`,
  );
  assert.equal(insertSql(pg, "t", []), "INSERT INTO t DEFAULT VALUES");
  assert.equal(deleteSql(pg, "t", [["id", "1"]]), `DELETE FROM t\nWHERE "id" = '1'`);
});

test("reads what was typed", () => {
  const column = (more: object = {}) => ({ name: "a", type: "text", notNull: false, text: true, fixed: false, ...more });
  assert.equal(typedValue(column(), null, "", true), null);
  assert.equal(typedValue(column(), null, "x", true), "x", "typing gives a value");
  assert.equal(typedValue(column(), null, "", false), "", "unchecked NULL is an empty text");
  assert.equal(typedValue(column(), "x", "x", true), null, "checked NULL wins");
  assert.equal(typedValue(column(), "a\r\nb", "a\nb", false), "a\r\nb", "line ends alone are no change");
  assert.equal(typedValue(column({ text: false }), "1", "", false), null);
  assert.equal(typedValue(column({ text: false, notNull: true }), "1", "", undefined), "");
});

test("writes rows in each format", () => {
  const fields = [{ name: "id", type: 23 }, { name: "t", type: 25 }, { name: "ok", type: 16 }];
  const write = (format: Format, rows: (string | null)[][], header = true) => {
    const writer = writerFor(format, fields, header, '"s"."t"', dialects.postgres);
    return writer.start + rows.map((row) => writer.row(row)).join("") + writer.end();
  };
  assert.equal(write("csv", [["1", "a\r\nb", "t"], ["2", null, null], ["3", "", "f"]]), 'id,t,ok\n1,"a\r\nb",t\n2,,\n3,"",f\n');
  assert.equal(write("csv", [], false), "");
  assert.equal(write("tsv", [["1", "a\tb", "t"]], false), '1\t"a\tb"\tt\n');
  assert.equal(write("json", []), "[]\n");
  assert.equal(write("json", [["01", "x", "t"]]), '[\n  {"id": "01", "t": "x", "ok": true}\n]\n', "a number is kept only when it reads the same");
  assert.equal(write("sql", []), "");
  const many = write("sql", Array.from({ length: 101 }, (_, i) => [String(i), "it's", null]));
  assert.equal(many.match(/INSERT INTO "s"\."t" \("id", "t", "ok"\) VALUES/g)?.length, 2);
  assert.ok(many.endsWith(",\n  (99, 'it''s', NULL);\nINSERT INTO \"s\".\"t\" (\"id\", \"t\", \"ok\") VALUES\n  (100, 'it''s', NULL);\n"));
  assert.equal(write("markdown", [["1", "a|b\\\nc", null]]), "| id | t | ok |\n| ---: | --- | --- |\n| 1 | a\\|b\\\\<br>c |  |\n");
});

test("names files and counts bytes", () => {
  assert.equal(utf8Length("aé김😀"), 1 + 2 + 3 + 4);
  assert.equal(fileName('../a/b:c*"', "markdown", new Date(2026, 0, 2, 3, 4, 5)), "__a_b_c__-20260102-030405.md");
  assert.equal(fileName("  ", "csv", new Date(2026, 11, 31, 23, 59, 59)), "export-20261231-235959.csv");
});

test("finds the table of a simple query", () => {
  assert.equal(tableOf("select * from users"), "users");
  assert.equal(tableOf('SELECT a, (select 1 from x) FROM "My"."T" -- c\nWHERE a > 1 order by a;'), '"My"."T"');
  assert.equal(tableOf("table s.t"), "s.t");
  assert.equal(tableOf("select extract(year from d) from t"), "t");
  for (const sql of ["select * from a join b on true", "select * from a, b", "select * from a x", "select * from (select 1) s", "select 1", "with x as (select 1) select * from x", "select * from only t"]) {
    assert.equal(tableOf(sql), null, sql);
  }
});

test("writes SQL for MySQL", () => {
  assert.equal(my.quoteName("a`b"), "`a``b`");
  assert.equal(my.quoteValue("it's"), "'it''s'");
  // `\` means something else in each sql_mode, so such texts are written as bytes of UTF-8.
  assert.equal(my.quoteValue("a\\b'"), "_utf8mb4 X'615c6227'");
  assert.equal(my.quoteValue("0xff", true), "0xff");
  assert.equal(my.quoteValue("0x", true), "X''");
  assert.equal(my.quoteValue("0xff"), "'0xff'", "only a binary column has bytes");
  assert.equal(condition(my, "a", "contains", "5%_!"), "CAST(`a` AS CHAR) LIKE '%5!%!_!!%' ESCAPE '!'");
  assert.equal(insertSql(my, "t", []), "INSERT INTO t () VALUES ()");
  assert.equal(
    updateSql(my, "`s`.`t`", [{ column: "a", before: "x", after: "y" }], [["id", "0x01", true]]),
    "UPDATE `s`.`t`\nSET `a` = 'y'\nWHERE `id` = 0x01\n  AND CAST(`a` AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin = 'x'",
  );
});

test("splits MySQL like the mysql client", () => {
  const split = (sql: string) => splitSql(sql, "mysql").map((one) => one.text);
  assert.deepEqual(split("select 'a;\\';' ; select \"b;\"\"\" # c;\n; select `x;``y` -- d;\n;select 1--2;"), ["select 'a;\\';'", 'select "b;"""', "select `x;``y`", "select 1--2"]);
  assert.deepEqual(split("/*!40101 SET NAMES utf8 */; /* gone; */ select 1"), ["/*!40101 SET NAMES utf8 */", "select 1"]);
  assert.deepEqual(split("select $$a; b$$"), ["select $$a", "b$$"], "no dollar quoting");
  // Bodies of procedures and triggers end with their END.
  const body = "CREATE DEFINER=`root`@`%` PROCEDURE p() BEGIN DECLARE x INT; IF x THEN SELECT CASE WHEN 1 THEN 2 END; END IF; WHILE x DO SET x = 0; END WHILE; lbl: BEGIN SELECT 1; END lbl; END";
  assert.deepEqual(split(`${body}; select 2`), [body, "select 2"]);
  assert.deepEqual(split("create trigger t before insert on a for each row begin set new.x = 1; end;\nselect 3"), ["create trigger t before insert on a for each row begin set new.x = 1; end", "select 3"]);
  assert.deepEqual(split("begin; select 1; commit"), ["begin", "select 1", "commit"], "a transaction isn't a block");
  // DELIMITER, as in dumps and scripts for the mysql client.
  assert.deepEqual(split("DELIMITER $$\nCREATE PROCEDURE q() BEGIN SELECT 1; END$$\nDELIMITER ;\nselect 4;"), ["CREATE PROCEDURE q() BEGIN SELECT 1; END", "select 4"]);
  assert.deepEqual(split("delimiter //\nselect 1; select 2//select 3//"), ["select 1; select 2", "select 3"]);
  assert.equal(tableOf("select * from `My T` where 1", "mysql"), "`My T`");
});

test("knows the statements that would end a read-only MySQL connection", () => {
  const sql = (text: string) => controlsTransaction(splitSql(text, "mysql")[0]);
  assert.ok(sql("set session transaction read write"));
  assert.ok(sql("SET @@session.transaction_read_only = 0"));
  assert.ok(sql("set autocommit = 0"));
  assert.ok(sql("XA START 'x'"));
  assert.ok(!sql("set @a = 1"));
});

test("logs in to MySQL", () => {
  const nonce = new TextEncoder().encode("abcdefghijklmnopqrst");
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
  // As MySQL computes them.
  const sha1 = (data: Buffer) => crypto.createHash("sha1").update(data).digest();
  const once = sha1(Buffer.from("pässword"));
  const expected = Buffer.from(once.map((byte, i) => byte ^ sha1(Buffer.concat([Buffer.from(nonce), sha1(once)]))[i]));
  assert.equal(hex(nativePassword("pässword", nonce)), expected.toString("hex"));
  assert.equal(nativePassword("", nonce).length, 0);
  const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest();
  const first = sha256(Buffer.from("pw"));
  const mixed = sha256(Buffer.concat([sha256(first), Buffer.from(nonce)]));
  assert.equal(hex(sha2Password("pw", nonce)), Buffer.from(first.map((byte, i) => byte ^ mixed[i])).toString("hex"));

  // What Node's OpenSSL decrypts with the private key, as the server does.
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  for (const format of ["spki", "pkcs1"] as const) {
    const pem = publicKey.export({ type: format, format: "pem" }) as string;
    assert.equal(readPublicKey(pem).e, 65537n);
    const secret = encryptedPassword(pem, "pässword", nonce);
    const plain = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" }, secret);
    const password = Buffer.from(plain.map((byte, i) => byte ^ nonce[i % nonce.length]));
    assert.equal(password.toString(), "pässword\0");
  }
  assert.throws(() => rsaEncrypt(publicKey.export({ type: "spki", format: "pem" }) as string, new Uint8Array(300)), /too long/);
});

test("completes MySQL names", () => {
  const database = { version: "", home: "shop", others: [], cut: false, schemas: [
    { name: "shop", relations: [{ oid: "1", name: "Orders", kind: "r", rows: 1, columns: [{ name: "order id", type: "int", notNull: true, primary: true }] }] },
  ] };
  const labels = (sql: string) => complete(sql, sql.length, database, "mysql")?.filter((one) => one.kind !== "keyword" && one.kind !== "function");
  assert.deepEqual(labels("select * from ")?.map((one) => one.insert), ["Orders", "shop"]);
  assert.deepEqual(labels("select o. from Orders o".slice(0, 9))?.map((one) => one.insert), []);
  assert.deepEqual(labels("select * from Orders o where o.")?.map((one) => one.insert), ["`order id`"]);
  assert.equal(complete("select # note", 13, database, "mysql"), null, "in a comment");
  assert.ok(complete("select ", 7, database, "mysql")!.some((one) => one.label === "group_concat"));
});

test("writes SQL for SQLite", () => {
  const lite = dialects.sqlite;
  assert.equal(lite.quoteName('a"b'), '"a""b"');
  assert.equal(lite.quoteValue("it's \\ x"), "'it''s \\ x'");
  assert.equal(lite.quoteValue("a\0b"), "CAST(X'610062' AS TEXT)");
  assert.deepEqual([lite.quoteValue("0x00FF", true), lite.quoteValue("0x00FF"), lite.quoteValue("5", true), lite.quoteValue("5"), lite.quoteValue("five", true)], ["X'00FF'", "'0x00FF'", "5", "'5'", "'five'"]);
  assert.equal(condition(lite, "a", "contains", "50%!'"), `CAST("a" AS TEXT) LIKE '%50!%!!''%' ESCAPE '!'`);
  assert.equal(updateSql(lite, "t", [{ column: "r", before: "1", after: "2" }], [["id", "7"]]), `UPDATE t\nSET "r" = '2'\nWHERE "id" = '7'\n  AND (CAST("r" AS TEXT) = '1' COLLATE BINARY OR typeof("r") = 'real' AND "r" = 1)`);
  assert.equal(deleteSql(lite, "t", [["rowid", "7"]], [["a", null], ["b", "x"]]), `DELETE FROM t\nWHERE "rowid" = '7'\n  AND "a" IS NULL\n  AND CAST("b" AS TEXT) = 'x' COLLATE BINARY`);
});

test("splits SQLite like its own shell", () => {
  const split = (sql: string) => splitSql(sql, "sqlite").map((one) => one.text);
  const trigger = "create temp trigger if not exists tr after insert on t begin insert into u values (1); select case when 1 then 2 end; end";
  assert.deepEqual(split(`${trigger}; x`), [trigger, "x"]);
  assert.deepEqual(split("begin; insert into t values ('\\'); end; x"), ["begin", "insert into t values ('\\')", "end", "x"]);
  assert.deepEqual(split("select [a;b], `c;``d`, \"e;\", $$; x -- ; y\n; /* /* ; */ z"), ["select [a;b], `c;``d`, \"e;\", $$", "x", "z"]);
  assert.equal(tableOf("select * from [my table] where a", "sqlite"), "[my table]");
});
