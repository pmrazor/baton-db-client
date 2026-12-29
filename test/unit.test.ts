import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import { md5Password, saltedPassword, Scram } from "../src/auth.ts";
import { complete } from "../src/complete.ts";
import { condition, deleteSql, insertSql, quoteValue, typedValue, updateSql } from "../src/edit.ts";
import type { Database } from "../src/schema.ts";
import { controlsTransaction, danger, mayHoldPassword, onlyReads, splitSql, statementAt } from "../src/sql.ts";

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
  version: "17", others: [], cut: false,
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
  assert.equal(condition('a"b', "contains", "5%_\\"), `"a""b"::text ILIKE E'%5\\\\%\\\\_\\\\\\\\%'`);
  assert.equal(condition("a", "is null", "x"), '"a" IS NULL');
  assert.equal(
    updateSql('"s"."t"', [{ column: "a", before: "1", after: null }, { column: "b", before: null, after: "x" }], [["id", "7"], ["k", "v"]]),
    `UPDATE "s"."t"\nSET "a" = NULL,\n    "b" = 'x'\nWHERE "id" = '7' AND "k" = 'v'\n  AND format('%s', "a") = '1'\n  AND "b" IS NULL`,
  );
  assert.equal(insertSql("t", []), "INSERT INTO t DEFAULT VALUES");
  assert.equal(deleteSql("t", [["id", "1"]]), `DELETE FROM t\nWHERE "id" = '1'`);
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
