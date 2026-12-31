#!/bin/sh
# The check `ingest-memory`: build //:ingest_memory, then print its result. The output of an action is not in the log of the
# check when the cache serves it, so the peaks of the memory come from the file.
set -eu
cd "$(dirname "$0")/.."
outputs="$(sh .desk/workflows/buck-base/scripts/buck-run.sh build //:ingest_memory --show-simple-output)"
file="$(echo "$outputs" | grep '/ingest_memory' | tail -n 1)"
[ -s "$file" ] || { echo "check-ingest-memory: //:ingest_memory gave no file: $outputs" >&2; exit 1; }
cat "$file"
