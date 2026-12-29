#!/bin/sh
# The end-to-end tests in parts that run at the same time, each with a server of its own.
cd "$(dirname "$0")/.." || exit 1
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
part() { node --test --test-name-pattern "$2" test/integration.test.ts > "$logs/$1" 2>&1 || touch "$logs/failed"; }
part 1 '^(tables: (filters|edits|never)|structure)' &
part 2 '^(tables: (adds|no edits|wide|many)|finds|survives)' &
part 3 '^(newer|logs|connects|does without)' &
part 4 '^(shows|loads|saves|keeps|stops|refuses|asks|adds|notices)' &
wait
if [ -e "$logs/failed" ]; then
  cat "$logs"/[1-4]
  exit 1
fi
grep -hE '^✔' "$logs"/[1-4]
all=$(grep -c '^test(' test/integration.test.ts)
ran=$(grep -hE '^✔' "$logs"/[1-4] | wc -l | tr -d ' ')
echo "$ran of $all tests passed"
# A new test has to fit one of the parts, and only one.
[ "$ran" = "$all" ]
