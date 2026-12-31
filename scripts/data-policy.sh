#!/bin/sh
# Check the tables of this repository against the data rules of the platform (@munhq/data-kit).
# Copy this file to scripts/data-policy.sh. The file data-policy.json names the sources of the schema.
# It needs Node, and one `desk login` on this computer, which sets up npm. npm gets the other tools.
# If data-policy.json holds exceptions, it also needs DESK_TOKEN, which reads the state of their issues:
# give the check "deskToken": "read" in .desk/config.json. Only desk sets DESK_TRY.
set -eu
cd "$(dirname "$0")/.."

PACKAGE="${DATA_POLICY_PACKAGE:-@munhq/data-kit@0.14.0}"

npm exec --yes --@munhq:registry=https://desk.review/v1/npm/ \
  --package="$PACKAGE" \
  --package=@electric-sql/pglite@0.6.4 \
  --package=@electric-sql/pglite-socket@0.3.5 \
  --package=@electric-sql/pglite-pgvector@0.2.0 \
  -- data-policy check .
