// What could be typed next in SQL. Knows nothing of Baton but the shape of its answer.

import type { Column, Database, Relation } from "./schema.ts";
import { splitSql, type Token, tokens } from "./sql.ts";

const words = (text: string): string[] => text.trim().split(/\s+/);

/** Offered as they are; `_` stands for a space. */
const KEYWORDS = words(`
  SELECT FROM WHERE JOIN LEFT_JOIN RIGHT_JOIN FULL_JOIN INNER_JOIN CROSS_JOIN LATERAL ON USING GROUP_BY ORDER_BY HAVING LIMIT
  OFFSET DISTINCT AS AND OR NOT IN EXISTS BETWEEN LIKE ILIKE IS_NULL IS_NOT_NULL NULL TRUE FALSE CASE WHEN THEN ELSE END ASC DESC
  NULLS_LAST NULLS_FIRST UNION UNION_ALL INTERSECT EXCEPT WITH RECURSIVE INSERT_INTO VALUES UPDATE SET DELETE_FROM RETURNING
  ON_CONFLICT DO_NOTHING DO_UPDATE_SET CREATE_TABLE CREATE_INDEX CREATE_VIEW ALTER_TABLE DROP_TABLE TRUNCATE ADD_COLUMN DROP_COLUMN
  PRIMARY_KEY REFERENCES UNIQUE DEFAULT BEGIN COMMIT ROLLBACK EXPLAIN EXPLAIN_ANALYZE OVER PARTITION_BY FILTER INTERVAL FOR_UPDATE
`).map((word) => word.replaceAll("_", " "));

const FUNCTIONS = words(`
  count sum avg min max coalesce nullif greatest least now date_trunc extract to_char to_date to_timestamp age lower upper length
  trim substring replace concat concat_ws split_part string_agg array_agg json_agg jsonb_agg json_build_object jsonb_build_object
  row_number rank dense_rank lag lead first_value last_value round ceil floor abs random generate_series unnest array_length cast
  regexp_replace regexp_matches gen_random_uuid
`);

/** Names that have to be quoted, though they look plain. */
const RESERVED = new Set(
  words(`
    all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create current_date current_role
    current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign from grant
    group having in initially intersect into lateral leading limit localtime localtimestamp not null offset on only or order placing
    primary references returning select session_user some symmetric table then to trailing true union unique user using variadic when
    where window with authorization binary collation concurrently cross freeze full ilike inner is isnull join left like natural
    notnull outer overlaps right similar tablesample verbose
  `),
);

/** Words that can't be the alias of a table before them. */
const NO_ALIAS = new Set(words("where on using set values join left right full inner cross natural group order having limit offset union intersect except returning window for fetch select default lateral tablesample when do"));

/** After these a table is named. */
const BEFORE_TABLE = new Set(words("from join into update table truncate only"));

const nameToInsert = (name: string): string => (/^[a-z_][a-z0-9_$]*$/.test(name) && !RESERVED.has(name) ? name : `"${name.replaceAll('"', '""')}"`);

/** The name as the server understands it. */
const nameOf = (token: Token): string => (token.kind === "name" ? token.text.slice(1, -1).replaceAll('""', '"') : token.text.toLowerCase());

const isName = (token: Token | undefined): token is Token => token?.kind === "word" || token?.kind === "name";
const isWord = (token: Token | undefined, set: Set<string>): boolean => token?.kind === "word" && set.has(token.text.toLowerCase());

/** A table that the statement uses. */
interface Used {
  alias: string;
  /** `null` for a name that isn't a known table, such as one from `WITH`. */
  relation: Relation | null;
}

function findRelation(database: Database, schema: string | null, name: string): Relation | null {
  // Without a schema, `public` first; the search path isn't known.
  const schemas = schema === null ? [...database.schemas].sort((a, b) => Number(b.name === "public") - Number(a.name === "public")) : database.schemas.filter((one) => one.name === schema);
  for (const one of schemas) {
    const found = one.relations.find((relation) => relation.name === name);
    if (found) return found;
  }
  return null;
}

function usedTables(all: Token[], database: Database): Used[] {
  const used: Used[] = [];
  // Whether a comma goes on with another table: in the list after FROM, outside of parentheses in it.
  let listDepth = -1;
  let depth = 0;
  for (let i = 0; i < all.length; i++) {
    const token = all[i];
    if (token.text === "(") depth += 1;
    else if (token.text === ")") {
      depth -= 1;
      if (depth < listDepth) listDepth = -1;
    }
    const starts = isWord(token, BEFORE_TABLE);
    if (starts && token.text.toLowerCase() === "from") listDepth = depth;
    else if (token.kind === "word" && depth === listDepth && /^(where|group|order|having|limit|union|returning|set)$/i.test(token.text)) listDepth = -1;
    if (!starts && !(token.text === "," && depth === listDepth)) continue;

    let at = i + 1;
    if (!isName(all[at]) || isWord(all[at], BEFORE_TABLE) || isWord(all[at], NO_ALIAS)) continue;
    let schema: string | null = null;
    let name = nameOf(all[at]);
    if (all[at + 1]?.text === "." && isName(all[at + 2])) {
      schema = name;
      name = nameOf(all[at + 2]);
      at += 2;
    }
    // A function, but not the columns of `INSERT INTO table (`.
    if (all[at + 1]?.text === "(" && token.text.toLowerCase() !== "into") continue;
    let alias = name;
    const as = all[at + 1]?.text.toLowerCase() === "as" ? 2 : 1;
    if (isName(all[at + as]) && !isWord(all[at + as], NO_ALIAS)) {
      alias = nameOf(all[at + as]);
      at += as;
    }
    used.push({ alias, relation: findRelation(database, schema, name) });
    i = at;
  }
  return used;
}

/** The names that `WITH` gives. */
function withNames(all: Token[]): string[] {
  if (all[0]?.text.toLowerCase() !== "with") return [];
  return all.filter((token, i) => isName(token) && /^as$/i.test(all[i + 1]?.text ?? "") && /^(\(|not|materialized)$/i.test(all[i + 2]?.text ?? "")).map(nameOf);
}

const columnItem = (column: Column, owner: string | null, insert = nameToInsert(column.name)): Completion => ({
  label: column.name,
  kind: "column",
  detail: owner === null ? column.type : `${column.type} · ${owner}`,
  insert,
});

const relationItem = (relation: Relation, schema: string, qualify: boolean): Completion => ({
  label: relation.name,
  kind: "table",
  detail: qualify ? schema : undefined,
  insert: (qualify ? `${nameToInsert(schema)}.` : "") + nameToInsert(relation.name),
});

/** Everything that fits at `offset`; Baton picks those that go on with what is typed. */
export function complete(sql: string, offset: number, database: Database = { version: "", others: [], schemas: [], cut: false }): Completion[] | null {
  const statement = splitSql(sql).findLast((one) => one.start <= offset);
  const from = statement?.start ?? 0;
  const between = statement ? sql.slice(from + statement.text.length, offset) : "";
  // Behind its `;`, a new one starts.
  const inside = statement && !between.includes(";") ? [...tokens(statement.text)].map((one) => ({ ...one, start: one.start + from, end: one.end + from })) : [];

  // In a string, a name in quotes or a comment; those that aren't closed go on to the end.
  for (const token of tokens(sql)) {
    if (token.start >= offset) break;
    const closed = token.kind === "comment" ? token.text.startsWith("/*") && token.text.endsWith("*/") : token.text.length > 1 && token.text.at(-1) === (token.kind === "name" ? '"' : token.text[0] === "$" ? "$" : "'");
    if (token.kind !== "word" && token.kind !== "mark" && (offset < token.end || (offset === token.end && !closed))) return null;
  }

  const all = inside.filter((token) => token.kind !== "comment");
  // Without the word that is being typed.
  const typed = all.find((token) => token.kind === "word" && token.start < offset && offset <= token.end);
  const before = all.filter((token) => token.end <= offset && token !== typed);
  const used = usedTables(all.filter((token) => token !== typed), database);
  const last = before.at(-1);

  if (last?.text === ".") {
    const owner = before.at(-2);
    if (!isName(owner)) return null;
    const name = nameOf(owner);
    if (before.at(-3)?.text === "." && isName(before.at(-4))) {
      return (findRelation(database, nameOf(before.at(-4)!), name)?.columns ?? []).map((column) => columnItem(column, null));
    }
    const relation = used.find((one) => one.alias === name)?.relation ?? null;
    const schema = database.schemas.find((one) => one.name === name);
    if (relation) return (relation.columns ?? []).map((column) => columnItem(column, null));
    if (schema) return schema.relations.map((one) => relationItem(one, schema.name, false));
    return (findRelation(database, null, name)?.columns ?? []).map((column) => columnItem(column, null));
  }

  const relations = database.schemas.flatMap((schema) => schema.relations.map((one) => relationItem(one, schema.name, schema.name !== "public")));
  const schemas = database.schemas.map((schema): Completion => ({ label: schema.name, kind: "schema", insert: nameToInsert(schema.name) }));
  const named = withNames(all).map((name): Completion => ({ label: name, kind: "table", detail: "WITH", insert: nameToInsert(name) }));

  // In the case that the user writes in.
  const sample = typed?.text ?? before.find((token) => token.kind === "word")?.text ?? "";
  const lower = sample !== "" && sample === sample.toLowerCase();
  const keywords = KEYWORDS.map((word): Completion => ({ label: lower ? word.toLowerCase() : word, kind: "keyword" }));

  if (isWord(last, BEFORE_TABLE)) return [...named, ...relations, ...schemas, ...keywords].slice(0, 5_000);

  const owners = new Map<string, number>();
  for (const { relation } of used) for (const column of relation?.columns ?? []) owners.set(column.name, (owners.get(column.name) ?? 0) + 1);
  const columns = used.flatMap(({ alias, relation }) =>
    (relation?.columns ?? []).map((column) => {
      const shared = owners.get(column.name)! > 1;
      return columnItem(column, used.length > 1 ? alias : null, (shared ? `${nameToInsert(alias)}.` : "") + nameToInsert(column.name));
    }),
  );
  const aliases = used.filter((one) => one.alias !== one.relation?.name).map((one): Completion => ({ label: one.alias, kind: "variable", detail: one.relation?.name, insert: nameToInsert(one.alias) }));
  const functions = FUNCTIONS.map((name): Completion => ({ label: name, kind: "function" }));
  return [...columns, ...aliases, ...keywords, ...functions, ...named, ...relations, ...schemas].slice(0, 5_000);
}
