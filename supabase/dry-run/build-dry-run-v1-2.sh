#!/usr/bin/env bash
# Builds the v1.2 dry run (place and time on listings): the migration run TWICE, then the checks,
# in one transaction. The checks always end with an exception (DRY RUN PASSED or DRY RUN FAILED),
# so nothing is ever kept, even without the final ROLLBACK. Needs v1.1 applied first.
#
#   bash supabase/dry-run/build-dry-run-v1-2.sh > /tmp/dry-run-v1-2.sql
#   supabase db query --remote=htzhwvthtcqudnxbsozd --yes -f /tmp/dry-run-v1-2.sql
#
# Expected: an error whose message starts with "DRY RUN PASSED".
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
m="$here/../migrations"
echo "BEGIN;"
for pass in 1 2; do
  echo "-- ===== pass $pass ====="
  cat "$m/20261218100000_partner_api_v1_2_place_time.sql"
done
cat "$here/20261218_checks.sql"
echo "ROLLBACK;"
