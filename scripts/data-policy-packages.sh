#!/bin/sh
# Unpack the packages that the check `data-policy` needs, from the archive of //:data_policy_modules. The cache holds the
# archive until a lock file or a manifest changes. scripts/data-policy.sh runs after it.
set -eu
cd "$(dirname "$0")/.."
outputs="$(sh .desk/workflows/buck-base/scripts/buck-run.sh build //:data_policy_modules --show-simple-output)"
file="$(echo "$outputs" | grep '/data_policy_modules\.tar\.gz$' | tail -n 1)"
[ -s "$file" ] || { echo "data-policy-packages: //:data_policy_modules gave no file: $outputs" >&2; exit 1; }
rm -rf node_modules packages/*/node_modules
tar -xzf "$file"
