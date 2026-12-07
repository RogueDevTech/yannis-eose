#!/bin/bash
# Local rehearsal of migration 0371 on fixtures.
# usage: run.sh <base_db_at_0370> <scratch_db>
set -euo pipefail
BASE=$1; DB=$2
HERE="$(cd "$(dirname "$0")" && pwd)"
MIG="$HERE/../../../../packages/shared/drizzle/0371_cart_orders_into_all_orders.sql"
dropdb --if-exists "$DB" >/dev/null 2>&1
createdb -T "$BASE" "$DB"
psql -v ON_ERROR_STOP=1 -qAt "$DB" -f "$HERE/seed.sql" >/dev/null
echo "seeded"
START=$(date +%s%N 2>/dev/null || date +%s)
psql -v ON_ERROR_STOP=1 -qAt "$DB" -1 -f "$MIG" >/dev/null
echo "0371 applied"
psql -v ON_ERROR_STOP=1 -qAt "$DB" -f "$HERE/verify.sql"
