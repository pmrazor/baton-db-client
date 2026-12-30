// Stands in for Baton: runs the extension in Baton's own helper process and answers its requests.
// Checks nothing of permissions; TLS is Node's here, not Baton's. Hosts that end with `.test` are this computer too, but the
// extension takes them for others.

import { type ChildProcess, spawn } from "node:child_process";
import net from "node:net";
import readline from "node:readline";
import tls from "node:tls";

type Json = any;

export class Baton {
  readonly storage = new Map<string, Json>();
  readonly secrets = new Map<string, string>();
  readonly opened: Json[] = [];
  readonly asked: Json[] = [];
  readonly toasts: string[] = [];
  readonly logs: string[] = [];
  readonly refreshed: string[] = [];
  /** Files of the folder that the extension wrote, and those it opened in the editor. */
  readonly files = new Map<string, string>();
  readonly edited: string[] = [];
  readonly settings: Json = { pageSize: 500, confirm: true };
  stopped: string | null = null;
  /** What the user answers next. */
  confirm = true;
  input: string | null = null;
  password: string | null = null;

  private readonly child: ChildProcess;
  private readonly calls = new Map<number, (result: Json) => void>();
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
    return this.call({ kind: "command", command, args, values, selections });
  }

  complete(key: string, params: Json, text: string): Promise<Json> {
    return this.call({ kind: "complete", completer: "sql", code: { view: "query", key, params, id: "sql", text, offset: text.length } });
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
      case "files.write":
        this.files.set(params.path, params.text);
        return null;
      case "editor.open":
        if (!this.files.has(params.path)) throw new Error("no such file");
        this.edited.push(params.path);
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
