#!/bin/sh
# Check the tables of this repository against the data rules of the platform (@munhq/data-kit).
# Copy this file to scripts/data-policy.sh. The file data-policy.json names the sources of the schema.
# It needs Node and NODE_AUTH_TOKEN, a token that reads GitHub Packages. npm gets the other tools.
# If data-policy.json holds exceptions, it also needs DESK_TOKEN, which reads the state of their issues:
# give the check "deskToken": "read" in .desk/config.json. Only desk sets DESK_TRY.
set -eu
cd "$(dirname "$0")/.."

PACKAGE="${DATA_POLICY_PACKAGE:-@munhq/data-kit@0.14.0}"

# npm reads the token from the variable, so no file and no argument holds its value.
settings=$(mktemp)
trap 'rm -f "$settings"' EXIT
cat > "$settings" <<'EOF'
@munhq:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
EOF

NPM_CONFIG_USERCONFIG="$settings" npm exec --yes \
  --package="$PACKAGE" \
  --package=@electric-sql/pglite@0.6.4 \
  --package=@electric-sql/pglite-socket@0.3.5 \
  --package=@electric-sql/pglite-pgvector@0.2.0 \
  -- data-policy check .
