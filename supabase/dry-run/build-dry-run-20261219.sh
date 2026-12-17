#!/usr/bin/env bash
# Builds the 19 Dec dry run: both migrations, each run TWICE, then the checks, in one
# transaction that always ends in an exception (DRY RUN PASSED / FAILED), so nothing is kept.
#   bash supabase/dry-run/build-dry-run-20261219.sh [--with-v1-2] > dry.sql
#   supabase db query --remote=htzhwvthtcqudnxbsozd --yes -f dry.sql
# --with-v1-2 runs the v1.2 migration first, to test the start_time guard too.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
m="$here/../migrations"
echo "BEGIN;"
if [ "${1:-}" = "--with-v1-2" ]; then cat "$m/20261218100000_partner_api_v1_2_place_time.sql"; fi
for pass in 1 2; do
  echo "-- ===== pass $pass ====="
  cat "$m/20261219090000_ops_partner_names.sql"
  cat "$m/20261219100000_partner_api_security.sql"
done
cat "$here/20261219_checks.sql"
echo "ROLLBACK;"
