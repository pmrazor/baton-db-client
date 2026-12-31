// What is kept between runs. Passwords are not here but in `baton.secrets`.

import type { Kind } from "./driver.ts";
import { mayHoldPassword } from "./sql.ts";

export interface Connection {
  id: string;
  /** PostgreSQL if missing: connections saved before there was MySQL. */
  kind?: Kind;
  name: string;
  host: string;
  port: number;
  user: string;
  database: string;
  /**
   * `auto`: encrypted unless the server is on this computer. `noverify`: encrypted, but anyone could pretend to be the server.
   * `off`: the user chose to do without.
   */
  tls: "auto" | "on" | "noverify" | "off";
  /** PEM of the certificate authority; the system's are used without it. */
  ca: string;
  servername: string;
  readOnly: boolean;
  /** SQLite: what the user picked. Baton gives only an id of it, never its path. The rest of the address is empty then. */
  file?: PickedFile;
}

export interface PickedFile {
  id: string;
  name: string;
  /** The user picked it to be changed too. */
  write: boolean;
}

export interface SavedQuery {
  id: string;
  name: string;
  connection: string;
  database: string;
  sql: string;
}

export interface HistoryEntry {
  id: string;
  time: number;
  connection: string;
  database: string;
  sql: string;
  ok: boolean;
  ms: number;
}

/** The last SQL that ran in a tab, for when Baton opens it again. */
export interface Draft {
  key: string;
  sql: string;
}

export const connections: Connection[] = [];
export const saved: SavedQuery[] = [];
export const history: HistoryEntry[] = [];
const drafts: Draft[] = [];

const lists = { connections, saved, history, drafts };

export const ready: Promise<void> = Promise.all(
  Object.entries(lists).map(async ([name, list]) => {
    const kept = await baton.storage.get<any[]>(name);
    if (Array.isArray(kept)) (list as any[]).push(...kept);
  }),
).then(() => {});

export const save = (name: keyof typeof lists): Promise<void> => baton.storage.set(name, lists[name]);

let ids = 0;
export const newId = (): string => {
  ids += 1;
  return `${Date.now().toString(36)}-${ids}${Math.floor(Math.random() * 1e6).toString(36)}`;
};

/** Keeps the newest that fit; they are first. */
function trim(list: { sql: string }[], count: number): void {
  let chars = 0;
  const fits = list.findIndex((one, i) => (chars += one.sql.length) > 800_000 || i >= count);
  if (fits >= 0) list.length = fits;
}

export async function remember(entry: Omit<HistoryEntry, "id">): Promise<void> {
  if (mayHoldPassword(entry.sql)) return;
  const same = history.findIndex((one) => one.sql === entry.sql && one.connection === entry.connection && one.database === entry.database);
  if (same >= 0) history.splice(same, 1);
  history.unshift({ id: newId(), ...entry });
  trim(history, 200);
  await save("history");
}

export async function keepDraft(key: string, sql: string): Promise<void> {
  const old = drafts.findIndex((one) => one.key === key);
  if (old >= 0) drafts.splice(old, 1);
  if (!mayHoldPassword(sql)) drafts.unshift({ key, sql });
  trim(drafts, 60);
  await save("drafts");
}

export async function dropDraft(key: string): Promise<void> {
  const at = drafts.findIndex((one) => one.key === key);
  if (at < 0) return;
  drafts.splice(at, 1);
  await save("drafts");
}

export const draftOf = (key: string): string => drafts.find((one) => one.key === key)?.sql ?? "";
