#!/usr/bin/env bash
# Builds the 17 Dec dry run: both migrations, each run TWICE, then the checks, in one
# transaction. The checks always end with an exception (DRY RUN PASSED or DRY RUN FAILED),
# so nothing is ever kept, even without the final ROLLBACK.
#
#   bash supabase/dry-run/build-dry-run.sh > /tmp/dry-run-20261217.sql
#   supabase db query --remote=htzhwvthtcqudnxbsozd --yes -f /tmp/dry-run-20261217.sql
#
# Expected: an error whose message starts with "DRY RUN PASSED".
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
m="$here/../migrations"
echo "BEGIN;"
for pass in 1 2; do
  echo "-- ===== pass $pass ====="
  cat "$m/20261217100000_partner_api_v1_1.sql"
  cat "$m/20261217110000_api_webhook_dispatch_cron.sql"
done
cat "$here/20261217_checks.sql"
echo "ROLLBACK;"
