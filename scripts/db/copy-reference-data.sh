#!/usr/bin/env bash
# Copies the platform's reference data from the stage database to production (docs/RELEASE.md §3). Runs only from
# the "Database" workflow (tags prod-data-plan-* / prod-data-apply-*). Business data (washes, customers, orders,
# staff, notifications, reviews, payments …) is never copied.
#
#   STAGE_DB_URL=… DB_URL=… bash scripts/db/copy-reference-data.sh plan|apply
#
# Tables: countries, areas, amenities, service_categories, admin_role_permissions, platform_settings.
# Rows already on production are kept (insert … on conflict do nothing), so it is safe to run again and never
# overwrites a value changed in production. Values are never printed, only counts.
set -euo pipefail
mode="${1:-}"
[[ "$mode" == "plan" || "$mode" == "apply" ]] || { echo "usage: $0 plan|apply" >&2; exit 2; }

STAGE_REF="tbcmgdwzarfdgzzmmele"
PROD_REF="euvtntyurffaeetyifrz"
fail() { echo "::error title=Reference data ${mode} refused::$1"; exit 1; }
summary() { [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] && echo "$1" >> "$GITHUB_STEP_SUMMARY"; echo "$1"; }

[[ -n "${STAGE_DB_URL:-}" && -n "${DB_URL:-}" ]] || fail "STAGE_DB_URL and DB_URL are required (GitHub Environment 'production')."
[[ "$STAGE_DB_URL" == *"$STAGE_REF"* && "$STAGE_DB_URL" != *"$PROD_REF"* ]] || fail "STAGE_DB_URL is not the stage project."
[[ "$DB_URL" == *"$PROD_REF"* && "$DB_URL" != *"$STAGE_REF"* ]] || fail "DB_URL is not the production project."

# Table → columns copied (updated_by points at a stage admin, so it is not copied).
declare -A COLS=(
  [countries]="code, name, currency, currency_symbol, currency_decimals, timezone, dial_code, lat, lng, active, sort_order, created_at, updated_at"
  [areas]="id, name, active, sort_order, created_at, updated_at, country_code, lat, lng"
  [amenities]="id, name, active, sort_order, created_at, updated_at"
  [service_categories]="id, name, active, sort_order, created_at, updated_at"
  [admin_role_permissions]="role, permission_key, level, updated_at"
  [platform_settings]="key, value, updated_at"
)
ORDER=(countries areas amenities service_categories admin_role_permissions platform_settings)

q() { psql "$1" -X -q -v ON_ERROR_STOP=1 -At -c "$2"; }
[[ "$(q "$DB_URL" "select count(*) from supabase_migrations.schema_migrations")" -gt 0 ]] \
  || fail "Production has no schema yet: apply the migrations first (prod-db-apply-*)."

summary "### Reference data stage → production ($mode)"
summary "| table | stage | production before | production after |"
summary "|---|---|---|---|"
for t in "${ORDER[@]}"; do
  src="$(q "$STAGE_DB_URL" "select count(*) from public.$t")"
  before="$(q "$DB_URL" "select count(*) from public.$t")"
  after="$before"
  if [[ "$mode" == "apply" ]]; then
    psql "$STAGE_DB_URL" -X -q -v ON_ERROR_STOP=1 -c "\\copy (select ${COLS[$t]} from public.$t) to stdout with (format csv)" \
      | psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -1 \
          -c "create temp table incoming as select ${COLS[$t]} from public.$t with no data" \
          -c "\\copy incoming from stdin with (format csv)" \
          -c "insert into public.$t (${COLS[$t]}) select ${COLS[$t]} from incoming on conflict do nothing"
    after="$(q "$DB_URL" "select count(*) from public.$t")"
  fi
  summary "| $t | $src | $before | $after |"
done
if [[ "$mode" == "plan" ]]; then echo "Plan only: nothing was changed."; fi
