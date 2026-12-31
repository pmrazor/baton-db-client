// Splits SQL into statements the way psql, mysql and sqlite3 do, and tells what a statement may do.

import type { Kind } from "./driver.ts";

export interface Statement {
  /** From its first word to its end, without the `;`. */
  text: string;
  /** Where `text` starts in the whole SQL. */
  start: number;
  /** Its unquoted words in upper case, without what is in strings and comments. */
  words: string[];
}

const TOKEN =
  /--[^\n]*|\/\*|'[^']*(?:''[^']*)*'?|"[^"]*(?:""[^"]*)*"?|\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|\d[\w.]*|\$\d+|\s+|[^]/y;
const ESCAPE_STRING = /'[^'\\]*(?:(?:\\[^]|'')[^'\\]*)*'?/y;
/**
 * MySQL: `#` and `-- ` (with a space) start comments, `\` escapes in strings, which `"` quotes too, and names are in backticks.
 * `$` can be in names, and there is no `$$` quoting.
 */
const MYSQL_TOKEN =
  /(?:#|--(?=[\s]|$))[^\n]*|\/\*|'[^'\\]*(?:(?:\\[^]|'')[^'\\]*)*'?|"[^"\\]*(?:(?:\\[^]|"")[^"\\]*)*"?|`[^`]*(?:``[^`]*)*`?|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*|\d[\w.]*|\s+|[^]/y;
/** SQLite: `''` is all that escapes, and names can also be in backticks or square brackets. */
const SQLITE_TOKEN =
  /--[^\n]*|\/\*|'[^']*(?:''[^']*)*'?|"[^"]*(?:""[^"]*)*"?|`[^`]*(?:``[^`]*)*`?|\[[^\]]*\]?|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|\d[\w.]*|\s+|[^]/y;
const COMMENT_EDGE = /\/\*|\*\//g;

/** The end of the block comment that starts at `at`; they nest in PostgreSQL. */
function commentEnd(sql: string, at: number): number {
  let depth = 0;
  COMMENT_EDGE.lastIndex = at;
  for (let edge = COMMENT_EDGE.exec(sql); edge; edge = COMMENT_EDGE.exec(sql)) {
    depth += edge[0] === "/*" ? 1 : -1;
    if (depth === 0) return COMMENT_EDGE.lastIndex;
  }
  return sql.length;
}

export interface Token {
  /** `name` is a word in quotes; `mark` is any other character or number. */
  kind: "word" | "name" | "string" | "comment" | "mark";
  text: string;
  start: number;
  end: number;
}

/** All but the white space, from `at` on. */
export function* tokens(sql: string, kind: Kind = "postgres", at = 0): Generator<Token> {
  if (kind === "mysql") {
    yield* mysqlTokens(sql, at);
    return;
  }
  if (kind === "sqlite") {
    yield* sqliteTokens(sql, at);
    return;
  }
  while (at < sql.length) {
    TOKEN.lastIndex = at;
    const text = TOKEN.exec(sql)![0];
    const start = at;
    at += text.length;
    if (/^\s/.test(text)) continue;
    let kind: Token["kind"] = "mark";
    if (text.startsWith("--")) kind = "comment";
    else if (text === "/*") {
      kind = "comment";
      at = commentEnd(sql, start);
    } else if (text[0] === "'") kind = "string";
    else if (text[0] === '"') kind = "name";
    else if (text.length > 1 && text.startsWith("$") && text.endsWith("$")) {
      kind = "string";
      const close = sql.indexOf(text, at);
      at = close < 0 ? sql.length : close + text.length;
    } else if (/^[A-Za-z_\u0080-\uffff]/.test(text)) {
      kind = "word";
      if (/^e$/i.test(text) && sql[at] === "'") {
        kind = "string";
        ESCAPE_STRING.lastIndex = at;
        at += ESCAPE_STRING.exec(sql)![0].length;
      }
    }
    yield { kind, text: sql.slice(start, at), start, end: at };
  }
}

function* mysqlTokens(sql: string, at: number): Generator<Token> {
  while (at < sql.length) {
    MYSQL_TOKEN.lastIndex = at;
    const text = MYSQL_TOKEN.exec(sql)![0];
    const start = at;
    at += text.length;
    if (/^\s/.test(text)) continue;
    let kind: Token["kind"] = "mark";
    if (text[0] === "#" || text.startsWith("--")) kind = "comment";
    else if (text === "/*") {
      // They don't nest. `/*! … */` and `/*+ … */` are run by the server, so they stay in the statement.
      const end = sql.indexOf("*/", at);
      at = end < 0 ? sql.length : end + 2;
      kind = /^\/\*[!+]/.test(sql.slice(start, start + 3)) ? "string" : "comment";
    } else if (text[0] === "'" || text[0] === '"') kind = "string";
    else if (text[0] === "`") kind = "name";
    else if (/^[A-Za-z_$\u0080-\uffff]/.test(text)) kind = "word";
    yield { kind, text: sql.slice(start, at), start, end: at };
  }
}

function* sqliteTokens(sql: string, at: number): Generator<Token> {
  while (at < sql.length) {
    SQLITE_TOKEN.lastIndex = at;
    const text = SQLITE_TOKEN.exec(sql)![0];
    const start = at;
    at += text.length;
    if (/^\s/.test(text)) continue;
    let kind: Token["kind"] = "mark";
    if (text.startsWith("--")) kind = "comment";
    else if (text === "/*") {
      kind = "comment";
      const end = sql.indexOf("*/", at);
      at = end < 0 ? sql.length : end + 2;
    } else if (text[0] === "'") kind = "string";
    else if (/^["`[]/.test(text)) kind = "name";
    else if (/^[A-Za-z_\u0080-\uffff]/.test(text)) kind = "word";
    yield { kind, text: sql.slice(start, at), start, end: at };
  }
}

export function splitSql(sql: string, kind: Kind = "postgres"): Statement[] {
  if (kind === "mysql") return splitMysql(sql);
  const found: Statement[] = [];
  let start = -1;
  let end = 0;
  let words: string[] = [];
  let parens = 0;
  // Inside `BEGIN ATOMIC ... END` of a function, or `BEGIN ... END` of SQLite's triggers, a `;` doesn't end the statement.
  const bodies = kind === "sqlite" ? ["TRIGGER"] : ["FUNCTION", "PROCEDURE"];
  let blocks = 0;

  const finish = () => {
    if (start >= 0) found.push({ text: sql.slice(start, end), start, words });
    start = -1;
    words = [];
    parens = 0;
    blocks = 0;
  };

  for (const token of tokens(sql, kind)) {
    if (token.kind === "comment") continue;
    if (token.text === ";" && parens === 0 && blocks === 0) {
      finish();
      continue;
    }
    if (start < 0) start = token.start;
    end = token.end;
    if (token.text === "(") parens += 1;
    else if (token.text === ")") parens = Math.max(0, parens - 1);
    else if (token.kind === "word") {
      const word = token.text.toUpperCase();
      words.push(word);
      if (words[0] === "CREATE" && words.slice(1, 5).some((one) => bodies.includes(one))) {
        if (word === "BEGIN" || (word === "CASE" && blocks > 0)) blocks += 1;
        else if (word === "END" && blocks > 0) blocks -= 1;
      }
    }
  }
  finish();
  return found;
}

/** Words after which `END` closes a block of a procedure that it didn't open with BEGIN. */
const END_OF = new Set(["IF", "LOOP", "WHILE", "REPEAT"]);

/**
 * Like the mysql client: `DELIMITER //` on a line of its own changes what ends a statement. Without it, the body of a procedure,
 * function, trigger or event goes from BEGIN to its END.
 */
function splitMysql(sql: string): Statement[] {
  const found: Statement[] = [];
  let delimiter = ";";
  let start = -1;
  let end = 0;
  let words: string[] = [];
  let parens = 0;
  let blocks = 0;
  /** An END whose next word tells whether it closes a block. */
  let ending = false;

  const finish = () => {
    if (start >= 0) found.push({ text: sql.slice(start, end), start, words });
    start = -1;
    words = [];
    parens = 0;
    blocks = 0;
    ending = false;
  };
  const closeEnd = (next: string) => {
    if (ending && !END_OF.has(next)) blocks = Math.max(0, blocks - 1);
    ending = false;
  };

  let at = 0;
  restart: while (at < sql.length) {
    for (const token of tokens(sql, "mysql", at)) {
      if (token.kind === "comment") continue;
      if (start < 0 && token.kind === "word" && token.text.toUpperCase() === "DELIMITER" && /(^|\n)[ \t]*$/.test(sql.slice(0, token.start))) {
        const lineEnd = sql.indexOf("\n", token.end);
        const chosen = sql.slice(token.end, lineEnd < 0 ? undefined : lineEnd).trim().split(/\s+/)[0];
        if (chosen) delimiter = chosen;
        at = lineEnd < 0 ? sql.length : lineEnd + 1;
        continue restart;
      }
      // A delimiter of its own can begin inside a word, as in `END$$`.
      const plain = token.kind === "word" || token.kind === "mark";
      const cut = plain ? sql.indexOf(delimiter, token.start) : -1;
      if (cut >= token.start && cut < token.end && (delimiter !== ";" || (parens === 0 && blocks === 0 && !ending) || (ending && blocks <= 1))) {
        if (cut > token.start) {
          if (start < 0) start = token.start;
          end = cut;
          if (token.kind === "word") words.push(sql.slice(token.start, cut).toUpperCase());
        }
        closeEnd("");
        finish();
        at = cut + delimiter.length;
        continue restart;
      }
      if (start < 0) start = token.start;
      end = token.end;
      if (token.text === "(") parens += 1;
      else if (token.text === ")") parens = Math.max(0, parens - 1);
      else if (token.kind === "word") {
        const word = token.text.toUpperCase();
        closeEnd(word);
        words.push(word);
        if (words[0] === "CREATE" && words.slice(1, 6).some((one) => ["PROCEDURE", "FUNCTION", "TRIGGER", "EVENT"].includes(one))) {
          if (word === "BEGIN" || (word === "CASE" && blocks > 0)) blocks += 1;
          else if (word === "END" && blocks > 0) ending = true;
        }
      }
    }
    break;
  }
  finish();
  return found;
}

/** The statement the cursor is in or right behind; between two, the one on the cursor's line or else the next. */
export function statementAt(statements: Statement[], sql: string, cursor: number): Statement | undefined {
  const next = statements.findIndex((one) => one.start > cursor);
  const before = statements[next < 0 ? statements.length - 1 : next - 1];
  if (!before || next < 0) return before ?? statements[next];
  const end = before.start + before.text.length;
  return cursor > end && sql.slice(end, cursor).includes("\n") ? statements[next] : before;
}

const WRITES = ["INSERT", "UPDATE", "DELETE", "MERGE"];

/**
 * Whether its rows can be read a page at a time. That keeps the statement open on the server, so what it changes would
 * not be saved until the end: only for those that just read.
 */
export function onlyReads({ words }: Statement): boolean {
  if (!["SELECT", "WITH", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC"].includes(words[0])) return false;
  return !words.some((word) => WRITES.includes(word) || word === "INTO");
}

/** What to ask the user about before running: all rows of a table are changed, or something is dropped. */
export function danger({ words }: Statement): "all-rows" | "drop" | null {
  if (words[0] === "EXPLAIN" && !words.includes("ANALYZE") && !words.includes("ANALYSE")) return null;
  if (words[0] === "DROP" || words[0] === "TRUNCATE" || (words[0] === "ALTER" && words.includes("DROP"))) return "drop";
  if (!["UPDATE", "DELETE", "WITH", "EXPLAIN"].includes(words[0]) || words.includes("WHERE")) return null;
  const changes = words.some(
    // Not `FOR UPDATE`, `FOR NO KEY UPDATE` and `ON CONFLICT DO UPDATE`.
    (word, i) => word === "DELETE" || (word === "UPDATE" && !["FOR", "KEY", "DO"].includes(words[i - 1])),
  );
  return changes ? "all-rows" : null;
}

const TRANSACTION = ["BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE", "PREPARE", "XA"];

/** Also those that would turn off MySQL's read-only mode of the connection. */
export function controlsTransaction({ words }: Statement): boolean {
  if (words[0] === "PREPARE") return words[1] === "TRANSACTION";
  if (words[0] === "SET" && words.some((word) => /READ_ONLY|^AUTOCOMMIT$/.test(word))) return true;
  return TRANSACTION.includes(words[0]) || (words[0] === "SET" && words.includes("TRANSACTION"));
}

/** Whether a password may be written in it. Such SQL is not kept, since storage isn't encrypted. */
export const mayHoldPassword = (sql: string): boolean => /\bpassword\b\s*'|\bpassword\s*=|\bidentified\s+by\b/i.test(sql);

/** Words after which a table name ends the part of a query that reads one table. */
const AFTER_TABLE = new Set(["WHERE", "ORDER", "LIMIT", "OFFSET", "FETCH", "FOR"]);

/**
 * The one table that a simple query reads: `SELECT … FROM name [WHERE …]` or `TABLE name`, as it is written there. `null` with joins, several tables,
 * a subquery as the source, aliases or anything else.
 */
export function tableOf(sql: string, kind: Kind = "postgres"): string | null {
  const list = [...tokens(sql, kind)].filter((one) => one.kind !== "comment");
  const word = (i: number): string => (list[i]?.kind === "word" ? list[i].text.toUpperCase() : "");
  let at: number;
  if (word(0) === "TABLE") at = 1;
  else if (word(0) === "SELECT") {
    // The first FROM outside of parentheses.
    let depth = 0;
    at = list.findIndex((one, i) => {
      if (one.text === "(") depth += 1;
      else if (one.text === ")") depth -= 1;
      return depth === 0 && word(i) === "FROM";
    });
    if (at < 0) return null;
    at += 1;
  } else return null;
  const isName = (i: number): boolean => list[i]?.kind === "name" || (list[i]?.kind === "word" && !["ONLY", "LATERAL"].includes(word(i)));
  if (!isName(at)) return null;
  let end = at + 1;
  if (list[end]?.text === "." && isName(end + 1)) end += 2;
  const next = list[end];
  if (next && next.text !== ";" && !AFTER_TABLE.has(word(end))) return null;
  return list.slice(at, end).map((one) => one.text).join("");
}

/** What PostgreSQL would say it did, such as `UPDATE 2` or `CREATE TABLE`. */
export function tagOf(sql: string, affected: number | null): string {
  const words = sql.replace(/^(\s|\/\*[^]*?\*\/|(#|-- )[^\n]*)+/, "").split(/[^A-Za-z]+/, 2).map((word) => word.toUpperCase());
  if (["INSERT", "UPDATE", "DELETE", "REPLACE"].includes(words[0])) return `${words[0]} ${affected ?? 0}`;
  if (["CREATE", "DROP", "ALTER", "TRUNCATE", "RENAME"].includes(words[0]) && words[1]) return `${words[0]} ${words[1]}`;
  return words[0] || "OK";
}
