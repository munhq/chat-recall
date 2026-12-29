#!/bin/sh
# The check `root`: build //:check, then print the number of Postgres tests that its shards ran (issue #90). The output of
# an action is not in the log of the check, and a shard that the cache serves prints nothing, so the number comes from the
# result of //:postgres_tests. That target fails when no Postgres test ran or when one skipped.
set -eu
cd "$(dirname "$0")/.."
outputs="$(sh .desk/workflows/buck-base/scripts/buck-run.sh build //:check //:postgres_tests --show-simple-output --keep-going)"
file="$(echo "$outputs" | grep '/postgres_tests\.txt$' | tail -n 1)"
[ -s "$file" ] || { echo "check-root: //:postgres_tests gave no file: $outputs" >&2; exit 1; }
cat "$file"
