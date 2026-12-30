// The MySQL protocol, which MariaDB speaks too, over `baton.socket`: the text protocol, one statement at a time. It knows nothing of the views.
// https://dev.mysql.com/doc/dev/mysql-server/latest/PAGE_PROTOCOL.html

import { type Client, type ConnectOptions, DbError, type Field, type Page, PasswordNeeded, type Status, type Value } from "./driver.ts";
import { t } from "./i18n.ts";
import { encryptedPassword, nativePassword, plainPassword, sha2Password } from "./mysql-auth.ts";

/** What MySQL says went wrong. */
export class MyError extends DbError {
  constructor(code: number, state: string, message: string) {
    super(message, {
      code: String(code),
      severity: "ERROR",
      detail: state ? `SQLSTATE ${state}` : undefined,
      authFailed: code === 1045,
      // Killed by us, or over max_execution_time.
      canceled: code === 1317 || code === 3024,
    });
    this.name = "MyError";
  }
}

const HANDSHAKE_TIMEOUT = 30_000;
/** A longer row is thrown away while it arrives. An extension may use 64 MB in all. */
const MAX_MESSAGE = 8 * 1024 * 1024;
const MAX_CELL = 256 * 1024;
/** When a page has this much, it ends early. */
const PAGE_BYTES = 3 * 1024 * 1024;
/** Beyond this, only the start of each value is kept. */
const PAGE_BYTES_HARD = 6 * 1024 * 1024;
const SHORT_CELL = 200;
/** When the rest of a result is more than this, the statement is stopped rather than read to its end. */
const DRAIN_BYTES = 4 * 1024 * 1024;
/** utf8mb4_general_ci, which MariaDB has too. */
const UTF8MB4 = 45;
const BINARY = 63;

const Capability = {
  LONG_PASSWORD: 0x1,
  /** Rows that UPDATE found, not only those it changed: an edit checks that it found exactly one. */
  FOUND_ROWS: 0x2,
  LONG_FLAG: 0x4,
  CONNECT_WITH_DB: 0x8,
  PROTOCOL_41: 0x200,
  SSL: 0x800,
  TRANSACTIONS: 0x2000,
  SECURE_CONNECTION: 0x8000,
  /** Needed for CALL. Several statements at once are not asked for: each is sent alone. */
  MULTI_RESULTS: 0x20000,
  PLUGIN_AUTH: 0x80000,
  PLUGIN_AUTH_LENENC_DATA: 0x200000,
  DEPRECATE_EOF: 0x1000000,
};
const WANTED = Object.values(Capability).reduce((all, one) => all | one, 0) & ~(Capability.CONNECT_WITH_DB | Capability.SSL);

const IN_TRANSACTION = 0x1;
const MORE_RESULTS = 0x8;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const NUMBER_TYPES = new Map([
  [0x00, 1700], // DECIMAL
  [0xf6, 1700], // NEWDECIMAL
  [0x01, 20], // TINYINT
  [0x02, 20], // SMALLINT
  [0x03, 20], // INT
  [0x08, 20], // BIGINT
  [0x09, 20], // MEDIUMINT
  [0x0d, 20], // YEAR
  [0x10, 20], // BIT, shown as a number
  [0x04, 700], // FLOAT
  [0x05, 701], // DOUBLE
  [0xf5, 114], // JSON
]);
const BIT = 0x10;
/** Types whose values are bytes when their character set is `binary`. */
const STRING_TYPES = new Set([0x0f, 0xf9, 0xfa, 0xfb, 0xfc, 0xfd, 0xfe, 0xff]);

interface Column extends Field {
  /** Shown as `0x…`. */
  binary: boolean;
  bit: boolean;
}

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const int16 = (n: number): number[] => [n & 255, (n >> 8) & 255];
const int32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

function lengthEncoded(n: number): number[] {
  if (n < 251) return [n];
  if (n < 0x10000) return [0xfc, ...int16(n)];
  if (n < 0x1000000) return [0xfd, n & 255, (n >> 8) & 255, (n >> 16) & 255];
  return [0xfe, ...int32(n), 0, 0, 0, 0];
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Reads the parts of one packet. */
class Cursor {
  at = 0;
  readonly body: Uint8Array;

  constructor(body: Uint8Array, at = 0) {
    this.body = body;
    this.at = at;
  }

  get left(): number {
    return this.body.length - this.at;
  }

  byte(): number {
    return this.body[this.at++];
  }

  int(bytes: number): number {
    let n = 0;
    for (let i = 0; i < bytes; i++) n += this.body[this.at + i] * 2 ** (8 * i);
    this.at += bytes;
    return n;
  }

  /** `null` for the NULL of a row. */
  length(): number | null {
    const first = this.byte();
    if (first < 0xfb) return first;
    if (first === 0xfb) return null;
    return this.int(first === 0xfc ? 2 : first === 0xfd ? 3 : 8);
  }

  bytes(length: number): Uint8Array {
    const taken = this.body.subarray(this.at, this.at + length);
    this.at += length;
    return taken;
  }

  text(length: number): string {
    return decoder.decode(this.bytes(length));
  }

  lengthText(): string {
    return this.text(this.length() ?? 0);
  }

  /** Up to a zero byte, or to the end. */
  zeroText(): string {
    const end = this.body.indexOf(0, this.at);
    const text = this.text((end < 0 ? this.body.length : end) - this.at);
    if (end >= 0) this.at += 1;
    return text;
  }

  rest(): Uint8Array {
    return this.bytes(this.left);
  }
}

interface Packet {
  body: Uint8Array;
  /** The packet was too long, and `body` is empty. */
  dropped: boolean;
}

/** Cuts what arrives into packets, joining those over 16 MB. */
class Reader {
  private readonly socket: Socket;
  private buffer: Uint8Array = new Uint8Array(0);
  /** The number of the packet that was read last. */
  seq = 0;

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

  private async skip(length: number): Promise<void> {
    let left = length;
    while (left > 0) {
      if (this.buffer.length === 0) this.buffer = await this.chunk();
      left -= this.take(Math.min(left, this.buffer.length)).length;
    }
  }

  async next(): Promise<Packet> {
    const parts: Uint8Array[] = [];
    let total = 0;
    let dropped = false;
    for (;;) {
      await this.fill(4);
      const head = this.take(4);
      const length = head[0] | (head[1] << 8) | (head[2] << 16);
      this.seq = head[3];
      total += length;
      if (dropped || total > MAX_MESSAGE) {
        dropped = true;
        parts.length = 0;
        await this.skip(length);
      } else {
        await this.fill(length);
        // A copy: the buffer is reused.
        parts.push(this.take(length).slice());
      }
      if (length < 0xffffff) break;
    }
    return { body: dropped ? new Uint8Array(0) : parts.length === 1 ? parts[0] : join(parts), dropped };
  }
}

/** The end of the rows. A row can start with 0xFE too, but only one of 16 MB or more. */
const isEnd = ({ body, dropped }: Packet): boolean => !dropped && body[0] === 0xfe && body.length < 0xffffff;

function errorOf(body: Uint8Array): MyError {
  const cursor = new Cursor(body, 1);
  const code = cursor.int(2);
  const state = body[cursor.at] === 0x23 ? (cursor.at++, cursor.text(5)) : "";
  return new MyError(code, state, cursor.text(cursor.left));
}

function readColumn(body: Uint8Array): Column {
  const cursor = new Cursor(body);
  for (let i = 0; i < 4; i++) cursor.lengthText(); // catalog, schema, table, original table
  const name = cursor.lengthText();
  cursor.lengthText(); // original name
  cursor.length(); // length of what follows
  const charset = cursor.int(2);
  cursor.int(4); // display length
  const type = cursor.byte();
  const binary = charset === BINARY && STRING_TYPES.has(type);
  return { name, type: binary ? 17 : (NUMBER_TYPES.get(type) ?? 25), binary, bit: type === BIT };
}

function readRow(body: Uint8Array, columns: Column[], maxCell: number, cut: Set<number>): Value[] {
  const cursor = new Cursor(body);
  return columns.map((column, i) => {
    const length = cursor.length();
    if (length === null) return null;
    const bytes = cursor.bytes(length);
    if (column.bit) return String(bytes.reduce((n, byte) => n * 256n + BigInt(byte), 0n));
    if (column.binary) {
      if (length * 2 + 2 <= maxCell) return `0x${hex(bytes)}`;
      cut.add(i);
      return `0x${hex(bytes.subarray(0, maxCell >> 1))}… (${t(`${length} bytes in all`, `모두 ${length}바이트`)})`;
    }
    if (length <= maxCell) return decoder.decode(bytes);
    cut.add(i);
    // Not in the middle of a character.
    let end = maxCell;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
    return `${decoder.decode(bytes.subarray(0, end))}… (${t(`${length} bytes in all`, `모두 ${length}바이트`)})`;
  });
}

/** What PostgreSQL would say it did, such as `UPDATE 2` or `CREATE TABLE`. */
function tagOf(sql: string, affected: number | null): string {
  const words = sql.replace(/^(\s|\/\*[^]*?\*\/|(#|-- )[^\n]*)+/, "").split(/[^A-Za-z]+/, 2).map((word) => word.toUpperCase());
  if (["INSERT", "UPDATE", "DELETE", "REPLACE"].includes(words[0])) return `${words[0]} ${affected ?? 0}`;
  if (["CREATE", "DROP", "ALTER", "TRUNCATE", "RENAME"].includes(words[0]) && words[1]) return `${words[0]} ${words[1]}`;
  return words[0] || "OK";
}

export class My implements Client {
  readonly kind = "mysql";
  version = "";
  status: Status = "I";
  notices: string[] = [];
  fields: Field[] | null = null;
  tag: string | null = null;
  affected: number | null = null;

  private readonly options: ConnectOptions;
  private readonly socket: Socket;
  private readonly reader: Reader;
  /** The connection's number on the server, for KILL QUERY. */
  private id = 0;
  private capabilities = 0;
  private columns: Column[] = [];
  /** Rows of the current result are still coming. */
  private rowsLeft = false;
  /** Another result comes after this one, as from CALL. */
  private moreResults = false;
  private rowCount = 0;
  private sql = "";
  private warnings = 0;
  private unfinished = false;
  private broken = false;
  /** The number of the next packet in this exchange, counting both sides. */
  private seq = 0;

  private constructor(options: ConnectOptions, socket: Socket) {
    this.options = options;
    this.socket = socket;
    this.reader = new Reader(socket);
  }

  get closed(): boolean {
    return this.broken || this.socket.closed;
  }

  get product(): string {
    return /mariadb/i.test(this.version) ? `MariaDB ${this.version.replace(/-?MariaDB.*/i, "")}` : `MySQL ${this.version}`;
  }

  static async connect(options: ConnectOptions): Promise<My> {
    const socket = await baton.socket.connect({ host: options.host, port: options.port, timeout: 15_000, signal: options.signal });
    const my = new My(options, socket);
    const stop = () => my.close();
    const timer = setTimeout(stop, HANDSHAKE_TIMEOUT);
    options.signal?.addEventListener("abort", stop);
    try {
      options.signal?.throwIfAborted();
      await my.login();
      // An open result keeps the server waiting to send; by default it gives up after 60 seconds.
      await my.run("SET SESSION net_write_timeout = 600");
      if (options.readOnly) await my.run("SET SESSION TRANSACTION READ ONLY");
      return my;
    } catch (error) {
      my.close();
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
    }
  }

  private async next(): Promise<Packet> {
    try {
      const packet = await this.reader.next();
      this.seq = (this.reader.seq + 1) & 255;
      return packet;
    } catch (error) {
      this.broken = true;
      throw error;
    }
  }

  /** Sends one packet, in parts of 16 MB if it is longer. */
  private async send(seq: number, payload: Uint8Array | number[]): Promise<void> {
    const body = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
    const parts: Uint8Array[] = [];
    for (let at = 0; ; ) {
      const length = Math.min(0xffffff, body.length - at);
      parts.push(Uint8Array.of(length & 255, (length >> 8) & 255, length >> 16, seq++ & 255), body.subarray(at, at + length));
      at += length;
      // A part of exactly 16 MB is followed by one more, even an empty one.
      if (length < 0xffffff) break;
    }
    this.seq = seq & 255;
    try {
      await this.socket.write(join(parts));
    } catch (error) {
      this.broken = true;
      throw error;
    }
  }

  /** Answers the server in the same exchange. */
  private reply(payload: Uint8Array | number[]): Promise<void> {
    return this.send(this.seq, payload);
  }

  private async login(): Promise<void> {
    const { user, database, tls, plainPassword: plainAllowed } = this.options;
    const { body: hello } = await this.next();
    if (hello[0] === 0xff) throw errorOf(hello);
    if (hello[0] !== 10) throw new Error(t("The server doesn't speak the MySQL protocol.", "MySQL 서버의 답이 아니에요."));
    const cursor = new Cursor(hello, 1);
    // MariaDB puts `5.5.5-` in front for old clients.
    this.version = cursor.zeroText().replace(/^5\.5\.5-/, "");
    this.id = cursor.int(4);
    let nonce = cursor.bytes(8);
    cursor.byte();
    let server = cursor.int(2);
    if (cursor.left) {
      cursor.byte(); // character set
      this.status = cursor.int(2) & IN_TRANSACTION ? "T" : "I";
      server += cursor.int(2) * 0x10000;
      const nonceLength = cursor.byte();
      cursor.bytes(10);
      if (server & Capability.SECURE_CONNECTION) nonce = join([nonce, cursor.bytes(Math.max(13, nonceLength - 8) - 1)]);
      cursor.byte();
    }
    let plugin = server & Capability.PLUGIN_AUTH ? cursor.zeroText() : "mysql_native_password";
    if (!(server & Capability.PROTOCOL_41)) throw new Error(t("This MySQL server is too old (before 4.1).", "너무 오래된 MySQL 서버예요(4.1 이전)."));

    this.capabilities = (WANTED & server) | (database ? Capability.CONNECT_WITH_DB : 0);
    const encrypted = tls !== null;
    if (tls) {
      if (!(server & Capability.SSL)) {
        throw new Error(t("The server doesn't support TLS, so Baton didn't log in. If you trust the network, choose Off for encryption in the connection's settings.", "서버가 TLS를 지원하지 않아서 로그인하지 않았어요. 믿을 수 있는 네트워크라면 연결 수정에서 암호화를 '끄기'로 바꿔 주세요."));
      }
      this.capabilities |= Capability.SSL;
      await this.reply([...int32(this.capabilities), ...int32(0x1000000), UTF8MB4, ...new Array(23).fill(0)]);
      await this.socket.startTls(tls);
    }

    const saved = await this.options.password();
    const password = saved ?? "";
    const answer = (name: string): Uint8Array => {
      switch (name) {
        case "mysql_native_password":
          return nativePassword(password, nonce);
        case "caching_sha2_password":
          return sha2Password(password, nonce);
        case "sha256_password":
          // Without TLS, 1 asks for the server's key.
          return encrypted ? plainPassword(password) : password ? Uint8Array.of(1) : Uint8Array.of(0);
        case "mysql_clear_password":
          if (!encrypted && !plainAllowed) {
            throw new Error(t("The server wants the password unencrypted, so Baton didn't send it. Turn on TLS.", "서버가 비밀번호를 암호화 없이 보내라고 해서 보내지 않았어요. TLS를 켜 주세요."));
          }
          return plainPassword(password);
        default:
          throw new Error(t(`This way to log in isn't supported (${name}).`, `지원하지 않는 로그인 방식이에요(${name}).`));
      }
    };
    const response = answer(plugin);
    await this.reply(
      join([
        Uint8Array.from([...int32(this.capabilities), ...int32(0x1000000), UTF8MB4, ...new Array(23).fill(0)]),
        encoder.encode(`${user}\0`),
        this.capabilities & Capability.PLUGIN_AUTH_LENENC_DATA ? Uint8Array.from(lengthEncoded(response.length)) : Uint8Array.of(response.length),
        response,
        database ? encoder.encode(`${database}\0`) : new Uint8Array(0),
        this.capabilities & Capability.PLUGIN_AUTH ? encoder.encode(`${plugin}\0`) : new Uint8Array(0),
      ]),
    );

    for (;;) {
      const { body } = await this.next();
      if (body[0] === 0x00) {
        this.readOk(body);
        return;
      }
      if (body[0] === 0xff) {
        const error = errorOf(body);
        if (error.authFailed && saved === null) throw new PasswordNeeded(t("This server needs a password.", "이 서버는 비밀번호가 필요해요."));
        throw error;
      }
      if (body[0] === 0xfe) {
        // Another way to log in, with a nonce of its own.
        const switched = new Cursor(body, 1);
        plugin = switched.zeroText();
        const data = switched.rest();
        nonce = data.at(-1) === 0 ? data.subarray(0, -1) : data;
        await this.reply(answer(plugin));
      } else if (body[0] === 0x01) {
        const data = body.subarray(1);
        if (data.length === 1 && data[0] === 3) continue; // The server had the password cached; OK follows.
        if (data.length === 1 && data[0] === 4) {
          // It wants the whole password: as it is over TLS, or else encrypted with its key, which 2 asks for.
          await this.reply(encrypted ? plainPassword(password) : Uint8Array.of(2));
        } else {
          await this.reply(encryptedPassword(decoder.decode(data), password, nonce));
        }
      } else {
        throw new Error(t("The server skipped a step of the login.", "서버가 로그인 단계를 건너뛰었어요."));
      }
    }
  }

  private readOk(body: Uint8Array): void {
    const cursor = new Cursor(body, 1);
    this.affected = cursor.length();
    cursor.length(); // last insert id
    this.setStatus(cursor.int(2));
    this.warnings = cursor.int(2);
  }

  private setStatus(flags: number): void {
    this.status = flags & IN_TRANSACTION ? "T" : "I";
    if (flags & MORE_RESULTS) this.moreResults = true;
  }

  /** The end of the rows: an OK packet with 0xFE in front, or an EOF packet from servers that don't know DEPRECATE_EOF. */
  private readEnd(body: Uint8Array): void {
    if (this.capabilities & Capability.DEPRECATE_EOF) {
      const affected = this.affected;
      this.readOk(body);
      this.affected = affected;
    } else {
      const cursor = new Cursor(body, 1);
      this.warnings = cursor.int(2);
      this.setStatus(cursor.int(2));
    }
  }

  /** Reads what comes first after a statement: OK, an error or the columns of rows. Gives the columns, or `null`. */
  private async header(): Promise<Column[] | null> {
    for (;;) {
      const { body } = await this.next();
      if (body[0] === 0x00) {
        this.readOk(body);
        return null;
      }
      if (body[0] === 0xff) {
        this.moreResults = false;
        throw errorOf(body);
      }
      if (body[0] === 0xfb) {
        // LOAD DATA LOCAL: the server asks for a file of this computer, which it doesn't get.
        this.notices.push(t("LOAD DATA LOCAL isn't supported.", "LOAD DATA LOCAL은 지원하지 않아요."));
        await this.reply([]);
        continue;
      }
      const count = new Cursor(body).length() ?? 0;
      const columns: Column[] = [];
      for (let i = 0; i < count; i++) columns.push(readColumn((await this.next()).body));
      if (!(this.capabilities & Capability.DEPRECATE_EOF)) await this.next();
      this.rowsLeft = true;
      return columns;
    }
  }

  async start(sql: string, rows: number): Promise<Page> {
    if (this.unfinished) await this.finish().catch(() => {});
    Object.assign(this, { notices: [], fields: null, tag: null, affected: null, warnings: 0, rowCount: 0, rowsLeft: false, moreResults: false, sql });
    const page: Page = { rows: [], bytes: 0, more: false, cut: new Set() };
    await this.send(0, [0x03, ...encoder.encode(sql)]);
    this.unfinished = true;
    let columns: Column[] | null;
    try {
      columns = await this.header();
    } catch (error) {
      this.unfinished = false;
      throw error;
    }
    if (!columns) {
      this.tag = tagOf(sql, this.affected);
      return page;
    }
    this.columns = columns;
    this.fields = columns.map(({ name, type }) => ({ name, type }));
    await this.fetchInto(page, rows);
    return page;
  }

  async fetch(rows: number): Promise<Page> {
    const page: Page = { rows: [], bytes: 0, more: false, cut: new Set() };
    await this.fetchInto(page, rows);
    return page;
  }

  private async fetchInto(page: Page, rows: number): Promise<void> {
    while (this.rowsLeft && page.rows.length < rows && page.bytes < PAGE_BYTES) {
      const packet = await this.next();
      if (isEnd(packet)) {
        this.rowsLeft = false;
        this.readEnd(packet.body);
        this.tag = `${tagOf(this.sql, null).split(" ")[0]} ${this.rowCount}`;
        break;
      }
      if (packet.body[0] === 0xff && !packet.dropped) {
        this.rowsLeft = false;
        this.moreResults = false;
        this.unfinished = false;
        throw errorOf(packet.body);
      }
      if (packet.dropped) {
        page.rows.push(this.columns.map(() => t("(row over 8 MB)", "(8 MB가 넘는 행)")));
        page.bytes += MAX_CELL;
        for (let i = 0; i < this.columns.length; i++) page.cut.add(i);
      } else {
        const row = readRow(packet.body, this.columns, page.bytes > PAGE_BYTES_HARD ? SHORT_CELL : MAX_CELL, page.cut);
        page.rows.push(row);
        for (const value of row) page.bytes += 16 + (value?.length ?? 0);
      }
      this.rowCount += 1;
    }
    page.more = this.rowsLeft;
  }

  async finish(): Promise<void> {
    if (!this.unfinished) return;
    this.unfinished = false;
    let error: unknown = null;
    let drained = 0;
    let canceled = false;
    const { fields, tag, affected } = this;
    for (;;) {
      while (this.rowsLeft) {
        const packet = await this.next();
        if (isEnd(packet)) {
          this.rowsLeft = false;
          this.readEnd(packet.body);
        } else if (packet.body[0] === 0xff && !packet.dropped) {
          this.rowsLeft = false;
          this.moreResults = false;
          const failed = errorOf(packet.body);
          if (!(canceled && failed.canceled)) error ??= failed;
        } else {
          drained += packet.body.length;
          if (!canceled && drained > DRAIN_BYTES) {
            canceled = true;
            await this.cancel();
          }
        }
      }
      if (!this.moreResults || error) break;
      // The next result of CALL; only the first is shown.
      this.moreResults = false;
      try {
        await this.header();
      } catch (failed) {
        error ??= failed;
      }
    }
    Object.assign(this, { fields, tag, affected });
    if (this.warnings && !error && this.notices.length < 200) await this.readWarnings();
    if (error) throw error;
  }

  private async readWarnings(): Promise<void> {
    const notices = this.notices;
    const state = { fields: this.fields, tag: this.tag, affected: this.affected, columns: this.columns, sql: this.sql, rowCount: this.rowCount };
    try {
      const rows = await this.run("SHOW WARNINGS LIMIT 50");
      notices.push(...rows.map(([level, code, message]) => `${level?.toUpperCase()} ${code}: ${message}`));
    } catch {
      // Not worth an error of its own.
    } finally {
      Object.assign(this, state, { notices });
    }
  }

  async run(sql: string): Promise<Value[][]> {
    const page = await this.start(sql, 20_000);
    await this.finish();
    return page.rows;
  }

  async ping(): Promise<void> {
    await this.send(0, [0x0e]);
    const { body } = await this.next();
    if (body[0] === 0xff) throw errorOf(body);
    this.readOk(body);
  }

  /** KILL QUERY from a connection of its own, which logs in again. The connection stays. */
  async cancel(): Promise<void> {
    if (this.closed || !this.id) return;
    try {
      const other = await My.connect({ ...this.options, readOnly: false, signal: undefined });
      try {
        await other.run(`KILL QUERY ${this.id}`);
      } finally {
        other.close();
      }
    } catch {
      // The statement may be over already.
    }
  }

  close(): void {
    if (!this.socket.closed && !this.broken) {
      this.send(0, [0x01])
        .catch(() => {})
        .finally(() => this.socket.close());
    }
    this.broken = true;
    // Ends a read that waits.
    setTimeout(() => this.socket.close(), 200);
  }
}
