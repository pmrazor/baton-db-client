// The open connections: one for each query tab, so that a transaction stays in its tab.

import { dialectOf, dialects } from "./dialect.ts";
import type { Client, ConnectOptions, Kind } from "./driver.ts";
import { t } from "./i18n.ts";
import { My } from "./mysql.ts";
import { Pg } from "./pg.ts";
import { Lite } from "./sqlite.ts";
import type { Connection } from "./store.ts";

/** Baton allows 16 sockets; canceling needs one too. */
const MAX_OPEN = 12;
/** And 8 SQLite files; the side bar and a test in the form need one too. */
const MAX_FILES = 6;
const IDLE = 5 * 60_000;
const IDLE_IN_TRANSACTION = 30 * 60_000;
/** An open result keeps its tables from being changed, so it isn't kept for long. */
const OPEN_RESULT = 2 * 60_000;

export const isLocal = (host: string): boolean => /^(localhost|.+\.localhost|127(\.\d+){3}|\[?::1\]?)$/i.test(host);

/** Whether others on the network can read what is sent. */
export const isExposed = (connection: Connection): boolean => connection.tls === "off" && !isLocal(connection.host);

export const secretName = (connection: string): string => `password-${connection}`;

export function connectOptions(connection: Connection, database: string, signal?: AbortSignal): ConnectOptions {
  const encrypt = connection.tls === "on" || connection.tls === "noverify" || (connection.tls === "auto" && !isLocal(connection.host));
  return {
    host: connection.host,
    port: connection.port,
    user: connection.user,
    database,
    tls: encrypt ? { ca: connection.ca || undefined, servername: connection.servername || undefined, verify: connection.tls !== "noverify" } : null,
    plainPassword: encrypt || isLocal(connection.host),
    password: () => baton.secrets.get(secretName(connection.id)),
    readOnly: connection.readOnly,
    signal,
  };
}

/** Opens a connection to the database of the connection's kind. */
export function connect(connection: Connection, database: string, signal?: AbortSignal): Promise<Client> {
  if (connection.kind === "sqlite") {
    if (!connection.file) return Promise.reject(new Error(t("Choose the file of this connection first.", "연결 수정에서 파일을 먼저 골라 주세요.")));
    return Lite.connect(connection.file.id, connection.readOnly, signal);
  }
  const options = connectOptions(connection, database, signal);
  return dialectOf(connection).kind === "mysql" ? My.connect(options) : Pg.connect(options);
}

export class Session {
  readonly connection: string;
  pg: Client | null = null;
  /** Something uses it now. */
  busy = false;
  usedAt = Date.now();
  /** Rows can still be fetched from the last statement. */
  openResult = false;
  /** Told when the open result was given up. */
  onSettled: (() => void) | null = null;
  /** The last statement runs in a read-only transaction that has to be ended. */
  private wrapped = false;
  private connecting: AbortController | null = null;
  private canceling: Promise<void> | null = null;
  private giveUp: number | undefined;

  constructor(connection: string) {
    this.connection = connection;
  }

  /** Takes the session for one piece of work, which has to call `end`. */
  begin(): void {
    this.busy = true;
  }

  end(): void {
    this.busy = false;
    this.usedAt = Date.now();
    clearTimeout(this.giveUp);
  }

  /** The connection, opened if needed. Fails if a transaction was open and is gone. */
  async open(connection: Connection, database: string): Promise<Client> {
    await this.canceling;
    const old = this.pg;
    if (old && !old.closed) {
      if (Date.now() - this.usedAt < 20_000) return old;
      // The server or something in between may have dropped it meanwhile.
      const timer = setTimeout(() => old.close(), 5_000);
      try {
        if (!this.openResult) await old.ping();
        return old;
      } catch {
        old.close();
      } finally {
        clearTimeout(timer);
      }
    }
    const wasInTransaction = old !== null && old.status !== "I" && !this.wrapped;
    this.pg = null;
    this.openResult = false;
    this.wrapped = false;
    if (wasInTransaction) {
      throw new Error(
        t("The connection was lost, and with it the open transaction. Nothing was run.", "연결이 끊겨 진행 중이던 트랜잭션이 사라졌어요. 이번 쿼리는 실행하지 않았어요."),
      );
    }
    makeRoom(dialectOf(connection).kind);
    this.connecting = new AbortController();
    try {
      this.pg = await connect(connection, database, this.connecting.signal);
      return this.pg;
    } finally {
      this.connecting = null;
    }
  }

  /** In a read-only connection the server itself refuses changes. MySQL's connection and SQLite's file are read-only as a whole. */
  async beginReadOnly(pg: Client): Promise<void> {
    const sql = dialects[pg.kind].beginReadOnly;
    if (!sql) return;
    await pg.run(sql);
    this.wrapped = true;
  }

  /** Ends the last statement, giving up the rows that were not fetched. */
  async settle(): Promise<void> {
    const { pg, wrapped } = this;
    this.openResult = false;
    this.wrapped = false;
    if (!pg || pg.closed) return;
    try {
      await pg.finish();
    } finally {
      if (wrapped && !pg.closed) await pg.run(pg.status === "E" ? "ROLLBACK" : "COMMIT");
    }
  }

  /** Does `work` alone, in a read-only transaction if the connection is one. */
  async use<T>(connection: Connection, database: string, work: (pg: Client) => Promise<T>): Promise<T> {
    if (this.busy) throw new Error(t("Something is still running in this tab.", "이 탭에서 아직 실행 중인 작업이 있어요."));
    this.begin();
    try {
      const pg = await this.open(connection, database);
      if (connection.readOnly) await this.beginReadOnly(pg);
      try {
        return await work(pg);
      } finally {
        await this.settle();
      }
    } finally {
      this.end();
    }
  }

  /** Stops what is running or connecting. */
  async stop(): Promise<void> {
    if (this.connecting) return this.connecting.abort();
    const pg = this.pg;
    if (!pg) return;
    // If the server doesn't react, the connection is given up.
    clearTimeout(this.giveUp);
    this.giveUp = setTimeout(() => pg.close(), 8_000);
    this.canceling = pg.cancel().catch(() => {
      if (this.busy) pg.close();
    });
    await this.canceling;
    this.canceling = null;
  }

  close(): void {
    this.connecting?.abort();
    this.pg?.close();
    this.pg = null;
    this.openResult = false;
    this.wrapped = false;
  }
}

const sessions = new Map<string, Session>();

/** The session of a tab. */
export function sessionOf(tab: string, connection: string): Session {
  let session = sessions.get(tab);
  if (!session || session.connection !== connection) {
    session?.close();
    session = new Session(connection);
    sessions.set(tab, session);
  }
  return session;
}

/** Gives up the connection of a tab that is gone. Its open transaction is rolled back by the server. */
export async function closeSession(tab: string): Promise<void> {
  const session = sessions.get(tab);
  if (!session) return;
  sessions.delete(tab);
  session.onSettled = null;
  // Closing alone would let a long query go on.
  if (session.busy) await session.stop().catch(() => {});
  session.close();
}

export function closeSessions(connection: string): void {
  for (const [key, session] of sessions) {
    if (session.connection !== connection) continue;
    session.close();
    sessions.delete(key);
  }
}

const open = (): Session[] => [...sessions.values()].filter((one) => one.pg && !one.pg.closed);

function makeRoom(kind: Kind): void {
  const files = kind === "sqlite";
  const all = open().filter((one) => (one.pg?.kind === "sqlite") === files);
  if (all.length < (files ? MAX_FILES : MAX_OPEN)) return;
  const oldest = all.filter((one) => !one.busy && one.pg?.status === "I" && !one.openResult).sort((a, b) => a.usedAt - b.usedAt)[0];
  if (!oldest) throw new Error(t("Too many connections are in use. Finish one first.", "사용 중인 연결이 너무 많아요. 하나를 먼저 끝내 주세요."));
  oldest.close();
}

// A tab can stay open for days: connections that aren't used are closed here.
setInterval(() => {
  for (const session of open()) {
    if (session.busy) continue;
    const idle = Date.now() - session.usedAt;
    if (session.openResult && idle > OPEN_RESULT) {
      session.begin();
      session
        .settle()
        .catch(() => session.close())
        .finally(() => {
          session.end();
          session.onSettled?.();
        });
    } else if (idle > (session.pg?.status === "I" ? IDLE : IDLE_IN_TRANSACTION)) {
      session.close();
      session.onSettled?.();
    }
  }
}, 15_000);
