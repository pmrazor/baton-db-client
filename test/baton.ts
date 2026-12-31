// Stands in for Baton: runs the extension in Baton's own helper process and answers its requests.
// Checks nothing of permissions; TLS and SQLite are Node's here, not Baton's, and SQLite can't be stopped. Hosts that end with `.test` are this computer too, but the
// extension takes them for others.

import { type ChildProcess, spawn } from "node:child_process";
import assert from "node:assert/strict";
import net from "node:net";
import readline from "node:readline";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import tls from "node:tls";

type Json = any;

/** One statement of SQLite, answered like Baton does: numbers beyond 2^53, infinities and bytes have shapes of their own. */
function query(db: DatabaseSync, sql: string, limit: number): Json {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  statement.setReturnArrays(true);
  const columns = statement.columns().map(({ name, type }) => ({ name, type }));
  const encode = (value: Json): Json => {
    if (typeof value === "bigint") return value >= -(2n ** 53n) + 1n && value < 2n ** 53n ? Number(value) : { i: String(value) };
    if (value === Infinity || value === -Infinity) return { f: value > 0 ? "inf" : "-inf" };
    return value instanceof Uint8Array ? { b: Buffer.from(value).toString("base64") } : value;
  };
  const before = db.prepare("SELECT total_changes() AS n").get()!.n;
  const changes = (): Json => (db.prepare("SELECT total_changes() AS n").get()!.n === before ? 0 : db.prepare("SELECT changes() AS n").get()!.n);
  if (!columns.length) {
    statement.run();
    return { columns, rows: [], more: false, changes: changes(), lastInsertRowid: 0 };
  }
  const rows: Json[] = [];
  let more = false;
  let bytes = 256;
  const reads = /^\s*(select|with|values|pragma)/i.test(sql);
  for (const found of statement.iterate() as Iterable<Json>) {
    const row = (found as Json[]).map(encode);
    bytes += JSON.stringify(row).length;
    if (rows.length >= limit || bytes > 4 * 1024 * 1024) {
      more = true;
      if (reads) break;
    } else rows.push(row);
  }
  return { columns, rows, more, changes: changes(), lastInsertRowid: 0 };
}

export class Baton {
  readonly storage = new Map<string, Json>();
  readonly secrets = new Map<string, string>();
  readonly opened: Json[] = [];
  readonly asked: Json[] = [];
  readonly toasts: string[] = [];
  readonly logs: string[] = [];
  readonly refreshed: string[] = [];
  /** Files that the user saved, by the name that was suggested. */
  readonly saved = new Map<string, string>();
  /** The path of the SQLite file that the user picks next, or `null` to cancel. */
  picks: string | null = null;
  /** Whether the user saves files; `false` cancels. */
  saves = true;
  readonly settings: Json = { pageSize: 500, confirm: true };
  stopped: string | null = null;
  /** What the user answers next. */
  confirm = true;
  input: string | null = null;
  password: string | null = null;

  private readonly child: ChildProcess;
  private readonly calls = new Map<number, (result: Json) => void>();
  private readonly databases = new Map<number, DatabaseSync>();
  private readonly saving = new Map<number, { name: string; parts: Buffer[] }>();
  private readonly sockets = new Map<number, { socket: net.Socket; chunks: AsyncIterator<Buffer>; host: string }>();
  private id = 0;

  get openSockets(): number {
    return this.sockets.size;
  }

  private readonly script: string;

  constructor(host: string, script: string) {
    this.script = script;
    this.child = spawn(host, { stdio: ["pipe", "pipe", "inherit"] });
    readline.createInterface({ input: this.child.stdout! }).on("line", (line) => this.receive(JSON.parse(line)));
  }

  start(): void {
    this.send({ type: "start", ext: "db", script: this.script, folder: { name: "test" }, settings: this.settings });
  }

  private send(message: Json): void {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private call(call: Json): Promise<Json> {
    const id = ++this.id;
    this.send({ type: "call", id, ext: "db", call });
    return new Promise((resolve, reject) => {
      this.calls.set(id, (result) => ("Ok" in result ? resolve(result.Ok) : reject(new Error(result.Err))));
    });
  }

  view(view: string, key = "", params: Json = null): Promise<Json> {
    return this.call({ kind: "view", view, key, params });
  }

  command(command: string, args: Json = null, values: Json = {}, selections: Json = {}): Promise<Json> {
    return this.call({ kind: "command", command, args, values, selections, edit: null });
  }

  /** The user changes a cell of a table in `view`. */
  edit(page: Json, row: number, column: number, value: string | null): Promise<Json> {
    const table = page.body.second;
    const { command, args } = table.edit;
    assert.ok(table.columns[column].editable && (value !== null || table.columns[column].nullable), "the cell can be edited");
    return this.call({ kind: "command", command, args: args ?? null, values: {}, selections: {}, edit: { row: table.rows[row].id, column, value, old: table.rows[row].cells[column] } });
  }

  complete(key: string, params: Json, text: string): Promise<Json> {
    return this.call({ kind: "complete", completer: "sql", code: { view: "query", key, params, id: "sql", text, offset: text.length } });
  }

  /** The user changes settings. */
  set(values: Json): void {
    Object.assign(this.settings, values);
    this.send({ type: "event", ext: "db", name: "settings.changed", data: this.settings });
  }

  closeTab(view: string, key: string): void {
    this.send({ type: "event", ext: "db", name: "view.closed", data: { view, key, params: null, values: {} } });
  }

  private receive(message: Json): void {
    if (message.type === "reply") {
      this.calls.get(message.id)?.(message.result);
      this.calls.delete(message.id);
    } else if (message.type === "log") {
      this.logs.push(message.text);
    } else if (message.type === "stopped") {
      this.stopped = message.error;
      console.error("STOPPED", message.error);
    } else if (message.type === "request") {
      this.answer(message.method, message.params).then(
        (value) => this.send({ type: "reply", id: message.id, result: { Ok: value ?? null } }),
        (error) => this.send({ type: "reply", id: message.id, result: { Err: String(error.message ?? error) } }),
      );
    }
  }

  private async answer(method: string, params: Json): Promise<Json> {
    switch (method) {
      case "storage.get":
        return this.storage.get(params.key) ?? null;
      case "storage.set":
        this.storage.set(params.key, params.value);
        return null;
      case "secrets.get":
        return this.secrets.get(params.name) ?? null;
      case "secrets.set":
        this.secrets.set(params.name, params.value);
        return null;
      case "secrets.delete":
        this.secrets.delete(params.name);
        return null;
      case "secrets.ask":
        this.asked.push({ method, ...params });
        if (this.password === null) return false;
        this.secrets.set(params.name, this.password);
        return true;
      case "ui.confirm":
        this.asked.push({ method, ...params });
        return this.confirm;
      case "ui.input":
        this.asked.push({ method, ...params });
        return this.input;
      case "ui.toast":
        this.toasts.push(params.text);
        return null;
      case "views.open":
        this.opened.push(params);
        return null;
      case "files.saveAs":
        this.asked.push({ method, ...params });
        if (!this.saves) return null;
        this.saving.set(params.id, { name: params.name, parts: [] });
        return { name: params.name };
      case "files.saveWrite":
        this.saving.get(params.id)!.parts.push(Buffer.from(params.base64, "base64"));
        return null;
      case "files.saveClose": {
        const { name, parts } = this.saving.get(params.id)!;
        this.saving.delete(params.id);
        this.saved.set(name, Buffer.concat(parts).toString("utf8"));
        return null;
      }
      case "files.saveAbort":
        this.saving.delete(params.id);
        return null;
      // These two come from Baton's real bridge, which does the rest itself.
      case "ask.open":
        this.asked.push({ method: "sqlite.pick", ...params });
        return this.picks;
      case "ask.save":
        this.asked.push({ method: "files.saveAs", ...params });
        return this.saves ? `${process.env.SAVE_DIR}/${params.name}` : null;
      case "sqlite.pick":
        this.asked.push({ method, ...params });
        return this.picks === null ? null : { id: this.picks, name: this.picks.split("/").at(-1) };
      case "sqlite.open": {
        if (!fs.existsSync(params.file) && !this.asked.some((one) => one.create)) throw new Error("unable to open database file");
        this.databases.set(params.id, new DatabaseSync(params.file, { readOnly: !params.write, timeout: 5_000 }));
        return null;
      }
      case "sqlite.exec":
        this.databases.get(params.id)!.exec(params.sql);
        return null;
      case "sqlite.query":
        return query(this.databases.get(params.id)!, params.sql, params.limit ?? 1_000);
      case "sqlite.cancel":
        return null;
      case "sqlite.close":
        this.databases.get(params.id)?.close();
        this.databases.delete(params.id);
        return null;
      case "views.refresh":
        this.refreshed.push(params.view);
        return null;
      case "socket.connect": {
        const socket = net.connect(params.port, params.host.endsWith(".test") ? "localhost" : params.host);
        await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
        socket.on("error", () => {});
        this.keep(params.id, socket, params.host);
        return null;
      }
      case "socket.startTls": {
        const { socket, host } = this.sockets.get(params.id)!;
        const options = params.tls ?? params;
        const secure = tls.connect({ socket, servername: options.servername ?? host, ca: options.ca ?? undefined, rejectUnauthorized: options.verify !== false });
        await new Promise((resolve, reject) => secure.once("secureConnect", resolve).once("error", reject));
        secure.on("error", () => {});
        this.keep(params.id, secure, host);
        return null;
      }
      case "socket.read": {
        const { chunks } = this.sockets.get(params.id)!;
        const next = await chunks.next();
        return next.done ? null : { base64: next.value.toString("base64") };
      }
      case "socket.write": {
        const { socket } = this.sockets.get(params.id)!;
        await new Promise<void>((resolve, reject) => socket.write(Buffer.from(params.base64, "base64"), (error) => (error ? reject(error) : resolve())));
        return null;
      }
      case "socket.close":
        this.sockets.get(params.id)?.socket.destroy();
        this.sockets.delete(params.id);
        return null;
    }
    throw new Error(`not in this test: ${method} ${JSON.stringify(params)}`);
  }

  /** Reads only when asked, and at most 64 KB, as Baton does. */
  private keep(id: number, socket: net.Socket, host: string): void {
    async function* chunks(): AsyncGenerator<Buffer> {
      for (;;) {
        const chunk: Buffer | null = socket.read();
        if (chunk) for (let at = 0; at < chunk.length; at += 65536) yield chunk.subarray(at, at + 65536);
        else if (socket.readableEnded || socket.destroyed) return;
        else
          await new Promise<void>((resolve) => {
            const done = () => {
              for (const name of ["readable", "end", "close"]) socket.off(name, done);
              resolve();
            };
            for (const name of ["readable", "end", "close"]) socket.on(name, done);
          });
      }
    }
    this.sockets.set(id, { socket, chunks: chunks(), host });
  }

  end(): void {
    this.child.kill();
  }
}
