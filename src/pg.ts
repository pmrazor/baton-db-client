// The PostgreSQL protocol (version 3.0) over `baton.socket`. It knows nothing of the views.
// https://www.postgresql.org/docs/current/protocol.html

import { md5Password, Scram } from "./auth.ts";
import { t } from "./i18n.ts";

export interface Address {
  host: string;
  port: number;
  /** `null`: not encrypted. */
  tls: TlsOptions | null;
}

export interface ConnectOptions extends Address {
  user: string;
  database: string;
  /** Whether the password may be sent as it is, if the server asks for that: only where nobody else can read it. */
  plainPassword: boolean;
  /** Called only if the server wants a password. `null` if there is none. */
  password: () => Promise<string | null>;
  signal?: AbortSignal;
}

export interface Field {
  name: string;
  /** The type's number in `pg_type`. */
  type: number;
}

export type Value = string | null;

export interface Page {
  rows: Value[][];
  /** About how much memory the rows take. */
  bytes: number;
  /** Whether there may be more rows to `fetch`. */
  more: boolean;
  /** The columns with a value that was too long to keep whole. */
  cut: Set<number>;
}

/** Idle, in a transaction, or in one that failed. */
export type Status = "I" | "T" | "E";

/** What the server says went wrong. */
export class PgError extends Error {
  readonly code: string;
  readonly severity: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly where?: string;
  /** The character of the statement it is about, counted from 1. */
  readonly position?: number;

  constructor(fields: Record<string, string>) {
    super(fields.M ?? "Unknown error");
    this.name = "PgError";
    this.code = fields.C ?? "";
    this.severity = fields.V ?? fields.S ?? "ERROR";
    this.detail = fields.D;
    this.hint = fields.H;
    this.where = fields.W;
    this.position = fields.P ? Number(fields.P) : undefined;
  }
}

/** The server wants a password and none is saved. */
export class PasswordNeeded extends Error {}

const HANDSHAKE_TIMEOUT = 30_000;
/** A longer message is thrown away while it arrives. An extension may use 64 MB in all. */
const MAX_MESSAGE = 8 * 1024 * 1024;
const MAX_CELL = 256 * 1024;
/** When a page has this much, it ends early. */
const PAGE_BYTES = 3 * 1024 * 1024;
/** Beyond this, only the start of each value is kept. */
const PAGE_BYTES_HARD = 6 * 1024 * 1024;
const SHORT_CELL = 200;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Part = number[] | string | Uint8Array;
const int16 = (n: number): number[] => [(n >> 8) & 255, n & 255];
const int32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A message to the server. Strings end with a zero byte. */
function message(type: string, ...parts: Part[]): Uint8Array {
  const body = join(parts.map((part) => (typeof part === "string" ? encoder.encode(`${part}\0`) : Uint8Array.from(part))));
  return join([encoder.encode(type), Uint8Array.from(int32(body.length + 4)), body]);
}

interface Message {
  type: string;
  body: Uint8Array;
  /** The message was too long, and `body` is empty. */
  dropped: boolean;
}

/** Cuts what arrives into messages. */
class Reader {
  private readonly socket: Socket;
  private buffer: Uint8Array = new Uint8Array(0);

  constructor(socket: Socket) {
    this.socket = socket;
  }

  private async chunk(): Promise<Uint8Array> {
    const chunk = await this.socket.read();
    if (chunk === null) throw new Error(t("The server closed the connection.", "서버가 연결을 끊었어요."));
    return chunk;
  }

  private async fill(length: number): Promise<void> {
    if (this.buffer.length >= length) return;
    const parts = [this.buffer];
    let have = this.buffer.length;
    while (have < length) {
      const chunk = await this.chunk();
      parts.push(chunk);
      have += chunk.length;
    }
    this.buffer = join(parts);
  }

  private take(length: number): Uint8Array {
    const taken = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return taken;
  }

  async next(): Promise<Message> {
    if (this.buffer.length < 5) await this.fill(5);
    const head = this.take(5);
    const type = String.fromCharCode(head[0]);
    const length = ((head[1] << 24) | (head[2] << 16) | (head[3] << 8) | head[4]) - 4;
    if (length < 0) throw new Error(t("The server doesn't speak the PostgreSQL protocol.", "PostgreSQL 서버의 답이 아니에요."));
    if (length > MAX_MESSAGE) {
      let left = length;
      while (left > 0) {
        if (this.buffer.length === 0) this.buffer = await this.chunk();
        left -= this.take(Math.min(left, this.buffer.length)).length;
      }
      return { type, body: new Uint8Array(0), dropped: true };
    }
    if (this.buffer.length < length) await this.fill(length);
    return { type, body: this.take(length), dropped: false };
  }
}

/** The texts of an error or a notice, by the letter of their kind. */
function fieldsOf(body: Uint8Array): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const part of decoder.decode(body).split("\0")) if (part) fields[part[0]] = part.slice(1);
  return fields;
}

const readInt32 = (bytes: Uint8Array, at: number): number =>
  (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];

function readFields(body: Uint8Array): Field[] {
  const fields: Field[] = [];
  const count = (body[0] << 8) | body[1];
  let at = 2;
  for (let i = 0; i < count; i++) {
    const end = body.indexOf(0, at);
    fields.push({ name: decoder.decode(body.subarray(at, end)), type: readInt32(body, end + 7) >>> 0 });
    at = end + 19;
  }
  return fields;
}

function readRow(body: Uint8Array, maxCell: number, cut: Set<number>): Value[] {
  const count = (body[0] << 8) | body[1];
  const row: Value[] = new Array(count);
  let at = 2;
  for (let i = 0; i < count; i++) {
    const length = readInt32(body, at);
    at += 4;
    if (length < 0) {
      row[i] = null;
      continue;
    }
    if (length <= maxCell) {
      row[i] = decoder.decode(body.subarray(at, at + length));
    } else {
      cut.add(i);
      // Not in the middle of a character.
      let end = at + maxCell;
      while (end > at && (body[end] & 0xc0) === 0x80) end -= 1;
      row[i] = `${decoder.decode(body.subarray(at, end))}… (${t(`${length} bytes in all`, `모두 ${length}바이트`)})`;
    }
    at += length;
  }
  return row;
}

async function openSocket(address: Address, signal?: AbortSignal): Promise<Socket> {
  const socket = await baton.socket.connect({ host: address.host, port: address.port, timeout: 15_000, signal });
  if (!address.tls) return socket;
  const timer = setTimeout(() => socket.close(), HANDSHAKE_TIMEOUT);
  try {
    await socket.write(Uint8Array.from([...int32(8), ...int32(80877103)]));
    const reply = await socket.read();
    // Anything after the one letter was not encrypted, and could be from someone in between.
    if (reply?.length !== 1 || reply[0] !== "S".charCodeAt(0)) {
      throw new Error(t("The server doesn't support TLS, so Baton didn't log in. If you trust the network, choose Off for encryption in the connection's settings.", "서버가 TLS를 지원하지 않아서 로그인하지 않았어요. 믿을 수 있는 네트워크라면 연결 수정에서 암호화를 '끄기'로 바꿔 주세요."));
    }
    await socket.startTls(address.tls);
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** One connection. It does one thing at a time: wait for each call before the next. */
export class Pg {
  status: Status = "I";
  /** Settings the server told, such as `server_version`. */
  readonly parameters: Record<string, string> = {};
  /** Notices since the last statement started. */
  notices: string[] = [];
  fields: Field[] | null = null;
  /** What the server says it did, such as `UPDATE 3`. `null` while there may be more rows. */
  tag: string | null = null;

  private readonly address: Address;
  private readonly socket: Socket;
  private readonly reader: Reader;
  private key: Uint8Array | null = null;
  /** A statement was started and `finish` was not called. */
  private unfinished = false;
  private broken = false;

  private constructor(address: Address, socket: Socket) {
    this.address = address;
    this.socket = socket;
    this.reader = new Reader(socket);
  }

  get closed(): boolean {
    return this.broken || this.socket.closed;
  }

  static async connect(options: ConnectOptions): Promise<Pg> {
    const pg = new Pg(options, await openSocket(options, options.signal));
    const stop = () => pg.close();
    const timer = setTimeout(stop, HANDSHAKE_TIMEOUT);
    options.signal?.addEventListener("abort", stop);
    try {
      options.signal?.throwIfAborted();
      await pg.login(options);
      return pg;
    } catch (error) {
      pg.close();
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
    }
  }

  private async login({ user, database, password, plainPassword }: ConnectOptions): Promise<void> {
    const settings = ["user", user, "database", database, "client_encoding", "UTF8", "application_name", "Baton DB Client"];
    const startup = join([Uint8Array.from(int32(196608)), ...settings.map((text) => encoder.encode(`${text}\0`)), new Uint8Array(1)]);
    await this.socket.write(join([Uint8Array.from(int32(startup.length + 4)), startup]));

    const secret = async (): Promise<string> => {
      const value = await password();
      if (value === null) throw new PasswordNeeded(t("This server needs a password.", "이 서버는 비밀번호가 필요해요."));
      return value;
    };
    let scram: Scram | null = null;
    let proven = false;
    for (;;) {
      const { type, body } = await this.next();
      if (type === "E") throw new PgError(fieldsOf(body));
      if (type === "K") this.key = body.slice();
      if (type === "Z") {
        this.status = String.fromCharCode(body[0]) as Status;
        return;
      }
      if (type !== "R") continue;

      const kind = readInt32(body, 0);
      const rest = body.subarray(4);
      if (kind === 0) {
        if (scram && !proven) throw new Error("The server skipped a step of the login");
      } else if (kind === 3) {
        if (!plainPassword) {
          throw new Error(t("The server wants the password unencrypted, so Baton didn't send it. Use TLS, or SCRAM-SHA-256 on the server.", "서버가 비밀번호를 암호화 없이 보내라고 해서 보내지 않았어요. TLS를 켜거나 서버의 로그인 방식을 SCRAM-SHA-256으로 바꿔 주세요."));
        }
        await this.socket.write(message("p", await secret()));
      } else if (kind === 5) {
        const salt = rest.slice(0, 4);
        await this.socket.write(message("p", md5Password(user, await secret(), salt)));
      } else if (kind === 10 && decoder.decode(rest).split("\0").includes("SCRAM-SHA-256")) {
        scram = new Scram(await secret());
        const first = encoder.encode(scram.first());
        await this.socket.write(message("p", "SCRAM-SHA-256", int32(first.length), first));
      } else if (kind === 11 && scram) {
        await this.socket.write(message("p", encoder.encode(await scram.final(decoder.decode(rest)))));
      } else if (kind === 12 && scram) {
        proven = scram.verify(decoder.decode(rest));
        if (!proven) throw new Error(t("The server couldn't prove that it knows the password.", "서버가 비밀번호를 아는지 증명하지 못했어요."));
      } else {
        throw new Error(t(`This way to log in isn't supported (${kind}).`, `지원하지 않는 로그인 방식이에요(${kind}).`));
      }
    }
  }

  /** The next message that is about what was asked; the server sends some others at any time. */
  private async next(): Promise<Message> {
    for (;;) {
      let got: Message;
      try {
        got = await this.reader.next();
      } catch (error) {
        this.broken = true;
        throw error;
      }
      if (got.type === "N") {
        const fields = fieldsOf(got.body);
        if (this.notices.length < 200) this.notices.push(`${fields.V ?? fields.S ?? "NOTICE"}: ${fields.M ?? ""}`);
      } else if (got.type === "S") {
        const [name, value] = decoder.decode(got.body).split("\0");
        this.parameters[name] = value;
      } else if (got.type !== "A") {
        return got;
      }
    }
  }

  private async send(...messages: Uint8Array[]): Promise<void> {
    try {
      await this.socket.write(join(messages));
    } catch (error) {
      this.broken = true;
      throw error;
    }
  }

  /**
   * Starts one statement and gives its first rows. Read on with `fetch`, and always end with `finish`:
   * outside of a transaction, that is what saves its changes. After an error it is already finished.
   */
  async start(sql: string, rows: number): Promise<Page> {
    // It ends a text in the protocol: what follows would not be sent as SQL.
    if (sql.includes("\0")) throw new Error(t("SQL can't have a zero character.", "SQL에는 NUL 문자를 넣을 수 없어요."));
    this.notices = [];
    this.fields = null;
    this.tag = null;
    this.unfinished = true;
    const page: Page = { rows: [], bytes: 0, more: true, cut: new Set() };
    const first = Math.min(rows, 100);
    await this.send(
      message("P", "", sql, int16(0)),
      message("B", "", "", int16(0), int16(0), int16(0)),
      message("D", encoder.encode("P"), ""),
      message("E", "", int32(first)),
      message("H"),
    );
    await this.collect(page);
    await this.fetchInto(page, rows);
    return page;
  }

  async fetch(rows: number): Promise<Page> {
    const page: Page = { rows: [], bytes: 0, more: true, cut: new Set() };
    await this.fetchInto(page, rows);
    return page;
  }

  /** Asks for a few rows at a time, as big rows could take more memory than there is. */
  private async fetchInto(page: Page, rows: number): Promise<void> {
    while (page.more && page.rows.length < rows && page.bytes < PAGE_BYTES) {
      const average = page.bytes / Math.max(1, page.rows.length);
      const fitting = average > 0 ? Math.ceil((PAGE_BYTES - page.bytes) / average) : 100;
      await this.send(message("E", "", int32(Math.max(1, Math.min(rows - page.rows.length, fitting, 1000)))), message("H"));
      await this.collect(page);
    }
  }

  /** Reads what one `Execute` gives. */
  private async collect(page: Page): Promise<void> {
    for (;;) {
      const { type, body, dropped } = await this.next();
      switch (type) {
        case "T":
          this.fields = readFields(body);
          break;
        case "D": {
          if (dropped) {
            page.rows.push((this.fields ?? []).map(() => t("(row over 8 MB)", "(8 MB가 넘는 행)")));
            page.bytes += MAX_CELL;
            for (let i = 0; i < (this.fields?.length ?? 0); i++) page.cut.add(i);
            break;
          }
          const row = readRow(body, page.bytes > PAGE_BYTES_HARD ? SHORT_CELL : MAX_CELL, page.cut);
          page.rows.push(row);
          for (const value of row) page.bytes += 16 + (value?.length ?? 0);
          break;
        }
        case "s":
          return;
        case "C":
          this.tag = decoder.decode(body.subarray(0, body.length - 1));
          page.more = false;
          return;
        case "I":
          this.tag = "";
          page.more = false;
          return;
        case "G":
          await this.send(message("f", t("COPY FROM STDIN isn't supported.", "COPY FROM STDIN은 지원하지 않아요.")));
          break;
        case "H":
          this.notices.push(t("What COPY TO STDOUT sent is not shown.", "COPY TO STDOUT이 보낸 내용은 보여주지 않아요."));
          break;
        case "E": {
          const error = new PgError(fieldsOf(body));
          // The server ends the connection after a FATAL error.
          await this.finish().catch(() => {});
          throw error;
        }
      }
    }
  }

  /** Ends the statement. Its unread rows are dropped, not canceled. An error can still come from here. */
  async finish(): Promise<void> {
    if (!this.unfinished) return;
    this.unfinished = false;
    await this.sync();
  }

  /** Also tells whether the connection still works. */
  async sync(): Promise<void> {
    await this.send(message("S"));
    let error: PgError | null = null;
    for (;;) {
      const { type, body } = await this.next();
      if (type === "E") error ??= new PgError(fieldsOf(body));
      if (type !== "Z") continue;
      this.status = String.fromCharCode(body[0]) as Status;
      if (error) throw error;
      return;
    }
  }

  /** Runs one short statement and gives all of its rows. */
  async run(sql: string): Promise<Value[][]> {
    const page = await this.start(sql, 20_000);
    await this.finish();
    return page.rows;
  }

  /**
   * Asks the server to stop the statement that is running, which then ends with error 57014. Done when the server has
   * handled it: after that it can't hit a later statement.
   */
  async cancel(): Promise<void> {
    if (!this.key || this.closed) return;
    const socket = await openSocket(this.address);
    const timer = setTimeout(() => socket.close(), 5_000);
    try {
      await socket.write(join([Uint8Array.from([...int32(this.key.length + 8), ...int32(80877102)]), this.key]));
      while ((await socket.read()) !== null);
    } catch {
      // Some servers just drop the connection.
    } finally {
      clearTimeout(timer);
      socket.close();
    }
  }

  close(): void {
    if (!this.socket.closed && !this.broken) this.socket.write(message("X")).catch(() => {}).finally(() => this.socket.close());
    this.broken = true;
    // Ends a read that waits. `X` is only a courtesy; without it the server notices the closed socket.
    setTimeout(() => this.socket.close(), 200);
  }
}
