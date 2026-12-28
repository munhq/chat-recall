#!/bin/sh
# Call every endpoint, method, page and MCP tool of the server with 1 record and with 10,000 records. Fail when one is
# slower than 150 ms, is over another limit, gives an error or has no test call (.desk/config.json, section `routes`):
#
#   sh scripts/request-budget.sh [--only "GET /api/projects"] [--list]
#
# 1. The app is the root of the self-host image. A runner with Buck2 takes it from the targets //:image-deps (the packages)
#    and //:selfhost-image (the app), whose parts come from the cache, so the gate of a landing needs no registry token. A machine with no Buck2 builds the
#    server with npm, and that install needs NODE_AUTH_TOKEN.
# 2. PostgreSQL and the JavaScript API of TypeScript are public packages (test/request-budget/tools).
# 3. The check of munhq/desk starts the server through test/request-budget/edge.mjs, on the data of seed.mjs.
#
# REQUEST_BUDGET_APP names a folder that holds a built app, and the script then builds none.
# 4. test/request-budget/rules.mjs reads the log of the server and fails on a request that broke a data rule.
#
# Exit 0: each one is inside its budget. Exit 1: one is over, or has no test call. Exit 2: the check did not run.
# Exit 75: other work on the machine left one with no verdict. desk records an error of the runner and queues the check again.
set -eu
cd "$(dirname "$0")/.."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT TERM
# PostgreSQL refuses to run as root. As another user, it reads its programs below this folder.
chmod 755 "$work"
app="${REQUEST_BUDGET_APP:-$work/root/app}"

if [ "${1:-}" != "--list" ] && [ -z "${REQUEST_BUDGET_APP:-}" ]; then
  if command -v buck2 >/dev/null 2>&1; then
    mkdir "$work/root"
    for target in image-deps selfhost-image; do
      DESK_IMAGE_ROOT="$work/root" sh .desk/workflows/buck-node/scripts/image-target.sh "//:$target"
    done
    # The two roots together are the image: a link with no target fails here, also one inside the packages.
    dead="$(find "$work/root/app" -xtype l)"
    [ -z "$dead" ] || { echo "dead links in the image: $dead" >&2; exit 1; }
  else
    [ -d node_modules ] || npm ci --no-audit --no-fund
    npx tsc -b packages/server
    app="$PWD"
  fi
fi

cp test/request-budget/tools/package.json test/request-budget/tools/package-lock.json "$work/"
npm ci --prefix "$work" --no-audit --no-fund --ignore-scripts --loglevel=error
# A package holds no links, so this script of the PostgreSQL package makes the links of its libraries.
node "$work/node_modules/@embedded-postgres/linux-x64/scripts/hydrate-symlinks.js"

# The check reads the endpoints with the JavaScript API of TypeScript, and it looks for the package from the folder of the
# code up to the root. It runs on a copy of its files below "$work", where it finds the package of the install above. The
# other checks read the same checkout at the same time, and a new file in it fails them.
mkdir -p "$work/checkout/.desk/workflows" "$work/checkout/test"
cp .desk/config.json "$work/checkout/.desk/"
cp -RL .desk/workflows/request-budget "$work/checkout/.desk/workflows/"
cp -R test/request-budget "$work/checkout/test/"
for package in engine server; do
  mkdir -p "$work/checkout/packages/$package"
  cp packages/$package/package.json packages/$package/tsconfig.json "$work/checkout/packages/$package/"
  cp -R "packages/$package/src" "$work/checkout/packages/$package/"
done
cp -R packages/server/cloud "$work/checkout/packages/server/"
cp tsconfig.json tsconfig.base.json "$work/checkout/"
cd "$work/checkout"

status=0
REQUEST_BUDGET_APP="$app" REQUEST_BUDGET_TOOLS="$work" REQUEST_BUDGET_LOG="$work/server.log" \
  node test/request-budget/shards.mjs "$@" || status=$?
if [ "$status" -eq 2 ] && [ -s "$work/server.log" ]; then
  echo "request-budget: the end of the output of the server"
  tail -n 60 "$work/server.log"
fi
# The log of the server names each request that broke a data rule of packages/server/src/data/rules.ts.
if [ "$status" -ne 2 ] && [ -s "$work/server.log" ]; then
  node test/request-budget/rules.mjs "$work/server.log" || status=1
fi
exit "$status"
