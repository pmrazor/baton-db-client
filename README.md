# DB Client for Baton

Connects to PostgreSQL, MySQL (and MariaDB) and SQLite from [Baton](https://github.com/Baton-IDE/Baton): browse and edit tables, run SQL with completions, export rows, and keep queries.

## Developing

```sh
npm ci
npm run watch     # builds extension/main.js on every save
npm run check     # types
npm test          # SQL splitting, completions and login, without a server
```

Load the `extension` folder in Baton (Extensions → **+**). Baton reloads it after every build.

`npm run test:db` runs the built extension in Baton's helper process against real PostgreSQL and MySQL servers that it makes in
temporary folders. Build the helper in the Baton repository with `cargo build --release -p baton-ext --bin baton-ext-host`, and set
`BATON_EXT_HOST` to its path, `PG_BIN` to a folder with `initdb` and `postgres`, and `MYSQL_BIN` to the `bin` folder of a MySQL 8.4
archive from dev.mysql.com, which needs no installing. Without `MYSQL_BIN`, the MySQL tests are left out.

`baton.d.ts` is a copy of `native/crates/ext/types/baton.d.ts` in the Baton repository.

## Releasing

1. Raise `version` in `extension/extension.json`.
2. `npm run release -- <folder of your fork of Baton-IDE/extensions>` checks, tests, builds, and copies the three files that users download.
3. Commit the `db-client` folder there, without `index.json`, and open a pull request.

## Files

| File | What it does |
| --- | --- |
| `extension/` | What users download. `main.js` is built. |
| `src/driver.ts` | What the views use of a connection, whatever the database |
| `src/pg.ts`, `src/auth.ts` | The PostgreSQL protocol and logging in. They know nothing of the views. |
| `src/mysql.ts`, `src/mysql-auth.ts` | The same for MySQL and MariaDB |
| `src/sqlite.ts` | SQLite files, which Baton itself opens (`baton.sqlite`) |
| `src/dialect.ts` | How SQL is written for each: quotes, literals and the statements that differ |
| `src/sessions.ts` | One connection for each query tab, idle ones closed |
| `src/sql.ts` | Splits SQL into statements and finds risky ones |
| `src/complete.ts` | What could be typed next |
| `src/schema.ts`, `src/mysql-schema.ts`, `src/sqlite-schema.ts`, `src/tree.ts` | The side bar |
| `src/edit.ts`, `src/structure.ts` | SQL that changes rows; all about one table |
| `src/formats.ts` | Rows as CSV, TSV, JSON, INSERT statements or Markdown |
| `src/form.ts`, `src/query.ts`, `src/table.ts`, `src/row.ts`, `src/export.ts` | The tabs |
| `src/store.ts` | What is kept: connections, saved queries, history (no passwords) |
