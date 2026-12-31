#!/bin/sh
# The end-to-end tests in parts that run at the same time, each with a server of its own.
# PostgreSQL and SQLite always; MySQL too when MYSQL_BIN is set.
cd "$(dirname "$0")/.." || exit 1
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
part() { node --test --test-name-pattern "$2" "${3:-test/integration.test.ts}" > "$logs/$1" 2>&1 || touch "$logs/failed"; }
part 1 '^(tables: (filters|edits|never)|structure)' &
part 2 '^(tables: (adds|no edits|wide|many|follows)|finds|survives)' &
part 3 '^(newer|logs|connects|does without|export)' &
part 4 '^(shows|loads|saves|keeps|stops|refuses|asks|adds|notices)' &
part 6 '^sqlite' test/sqlite.test.ts &
# Not those of SQLite that need Baton's own.
all=$(($(grep -c '^test(' test/integration.test.ts) + $(grep '^test(' test/sqlite.test.ts | grep -vc 'skip:')))
if [ -n "$MYSQL_BIN" ]; then
  part 5 '^mysql' test/mysql.test.ts &
  all=$((all + $(grep -c '^test(' test/mysql.test.ts)))
else
  echo "MYSQL_BIN isn't set: the MySQL tests don't run."
fi
wait
if [ -e "$logs/failed" ]; then
  cat "$logs"/[1-6]* 2>/dev/null
  exit 1
fi
grep -hE '^✔' "$logs"/[1-6]* 2>/dev/null
ran=$(grep -hE '^✔' "$logs"/[1-6]* 2>/dev/null | wc -l | tr -d ' ')
echo "$ran of $all tests passed"
# A new test has to fit one of the parts, and only one.
[ "$ran" = "$all" ]
