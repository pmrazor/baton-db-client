// What the views use of a connection, whatever the database. Each database has a file of its own that does it.

export type Kind = "postgres" | "mysql" | "sqlite";

export interface Address {
  host: string;
  port: number;
  /** `null`: not encrypted. */
  tls: TlsOptions | null;
}

export interface ConnectOptions extends Address {
  user: string;
  /** Empty for none, where the database allows that. */
  database: string;
  /** Whether the password may be sent as it is, if the server asks for that: only where nobody else can read it. */
  plainPassword: boolean;
  /** Called only if the server wants a password. `null` if there is none. */
  password: () => Promise<string | null>;
  /** The server itself refuses changes, where it can do that for a whole connection. */
  readOnly: boolean;
  signal?: AbortSignal;
}

export interface Field {
  name: string;
  /** PostgreSQL's number of the type in `pg_type`; other databases give the nearest, so that values are shown alike. */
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
  /** SQLite: the columns with bytes in some of these rows, whatever their type says. */
  blobs?: Set<number>;
}

/** Idle, in a transaction, or in one that failed. */
export type Status = "I" | "T" | "E";

/** One connection. It does one thing at a time: wait for each call before the next. */
export interface Client {
  readonly kind: Kind;
  /** Of the server, such as `16.4`. */
  readonly version: string;
  /** The name and version of the server, such as `MariaDB 11.4.2`. */
  readonly product: string;
  readonly closed: boolean;
  status: Status;
  /** Notices and warnings of the last statement. */
  notices: string[];
  fields: Field[] | null;
  /** What the server says it did, such as `UPDATE 3`. `null` while there may be more rows. */
  tag: string | null;
  /** How many rows the last statement changed, if the server says. */
  affected: number | null;
  /**
   * Starts one statement and gives its first rows. Read on with `fetch`, and always end with `finish`:
   * outside of a transaction, that is what saves its changes. After an error it is already finished.
   */
  start(sql: string, rows: number): Promise<Page>;
  fetch(rows: number): Promise<Page>;
  /** Ends the statement; its rows that were not read are given up. An error can still come from here. */
  finish(): Promise<void>;
  /** Runs one short statement and gives all of its rows. */
  run(sql: string): Promise<Value[][]>;
  /** Tells whether the connection still works. */
  ping(): Promise<void>;
  /** Asks the server to stop what runs. Done when the server has handled it. */
  cancel(): Promise<void>;
  close(): void;
}

/** What the server says went wrong. */
export class DbError extends Error {
  readonly code: string;
  readonly severity: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly where?: string;
  /** The character of the statement it is about, counted from 1. */
  readonly position?: number;
  /** The user or the password is wrong. */
  readonly authFailed: boolean;
  /** The statement was canceled, by the user or by a time limit. */
  readonly canceled: boolean;

  constructor(message: string, fields: Omit<DbError, keyof Error>) {
    super(message);
    this.name = "DbError";
    Object.assign(this, fields);
    this.code = fields.code;
    this.severity = fields.severity;
    this.authFailed = fields.authFailed;
    this.canceled = fields.canceled;
  }
}

/** The server wants a password and none is saved. */
export class PasswordNeeded extends Error {}
