#!/usr/bin/env bash
# Production settings that are not part of the schema (baseline header): Vault secrets, edge functions and their
# secrets. Runs only from the "Database" workflow (tags prod-config-plan-* / prod-config-apply-*). Values come from
# the GitHub Environment 'production' (scripts/release/setup-secrets.mjs) and are never printed.
#
#   bash scripts/db/configure-production.sh plan|apply <schema-checkout>
#
# Vault: firebase_service_account, send_push_url, send_push_webhook_secret, panel_push_secret,
#        panel_push_vendor_url, panel_push_admin_url (created or updated).
# Functions: send-push, share-wash, send-sms-whatsapp (all --no-verify-jwt: database webhook, public link, Auth hook).
#        send-push reads FIREBASE_SERVICE_ACCOUNT / PUSH_WEBHOOK_SECRET from Vault when they are not function
#        secrets (send-push/index.ts), so Vault is the single place for them.
# Vercel: FIREBASE_SERVICE_ACCOUNT on the production portals (VERCEL_TOKEN of the 'production' environment).
# Not here (owner, when the production apps ship): the WhatsApp OTP provider (WAPILOT_*) and the Auth "Send SMS"
# hook secret SEND_SMS_HOOK_SECRET.
set -euo pipefail
mode="${1:-}"
schema="${2:-}"
[[ "$mode" == "plan" || "$mode" == "apply" ]] || { echo "usage: $0 plan|apply <schema-checkout>" >&2; exit 2; }
[[ -d "$schema/supabase/functions" ]] || { echo "::error::$schema/supabase/functions not found" >&2; exit 2; }

PROD_REF="euvtntyurffaeetyifrz"
STAGE_REF="tbcmgdwzarfdgzzmmele"
VENDOR_HOST="${VENDOR_HOST:-washup-partners.vercel.app}"
VERCEL_PROJECTS="${VERCEL_PROJECTS:-washup-partners washup-admin-eg}"
ADMIN_HOST="${ADMIN_HOST:-washup-admin-eg.vercel.app}"
fail() { echo "::error title=Production configuration ${mode} refused::$1"; exit 1; }
summary() { [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] && echo "$1" >> "$GITHUB_STEP_SUMMARY"; echo "$1"; }

[[ "${DB_URL:-}" == *"$PROD_REF"* && "${DB_URL:-}" != *"$STAGE_REF"* ]] || fail "DB_URL is not the production project."
# The Firebase service account is the same project as stage (the store apps): when it is not a GitHub secret it is
# read from the stage Vault (STAGE_DB_URL), never printed.
firebase_source="GitHub secret"
if [[ -z "${FIREBASE_SERVICE_ACCOUNT:-}" && -n "${STAGE_DB_URL:-}" ]]; then
  [[ "$STAGE_DB_URL" == *"$STAGE_REF"* && "$STAGE_DB_URL" != *"$PROD_REF"* ]] || fail "STAGE_DB_URL is not the stage project."
  FIREBASE_SERVICE_ACCOUNT="$(psql "$STAGE_DB_URL" -X -At -c "select decrypted_secret from vault.decrypted_secrets where name = 'firebase_service_account'")"
  [[ -n "$FIREBASE_SERVICE_ACCOUNT" ]] && echo "::add-mask::$FIREBASE_SERVICE_ACCOUNT"
  firebase_source="stage Vault"
fi
missing=""
for v in SUPABASE_ACCESS_TOKEN FIREBASE_SERVICE_ACCOUNT PANEL_PUSH_SECRET SEND_PUSH_SECRET; do [[ -n "${!v:-}" ]] || missing="$missing $v"; done
[[ -z "$missing" ]] || fail "Missing secrets in the GitHub Environment 'production':$missing (scripts/release/setup-secrets.mjs)."
[[ "$(psql "$DB_URL" -X -At -c "select count(*) from supabase_migrations.schema_migrations")" -gt 0 ]] \
  || fail "Production has no schema yet: apply the migrations first (prod-db-apply-*)."

functions=(send-push share-wash send-sms-whatsapp)
summary "### Production configuration ($mode)"
summary "Vault: firebase_service_account, send_push_url, send_push_webhook_secret, panel_push_secret, panel_push_vendor_url (https://$VENDOR_HOST/…), panel_push_admin_url (https://$ADMIN_HOST/…)"
summary "Functions: ${functions[*]} (--no-verify-jwt)"
summary "Firebase service account: from the $firebase_source; also set as FIREBASE_SERVICE_ACCOUNT on ${VERCEL_PROJECTS}"

# --- Vercel production projects (washup2): variable names only, never values --------------------------------
vercel_api() { curl -fsS -H "Authorization: Bearer $VERCEL_TOKEN" -H "Content-Type: application/json" "$@"; }
if [[ -n "${VERCEL_TOKEN:-}" && -n "${VERCEL_SCOPE:-}" ]]; then
  for p in $VERCEL_PROJECTS; do
    names="$(vercel_api "https://api.vercel.com/v10/projects/$p/env?slug=$VERCEL_SCOPE"       | jq -r '[.envs[] | select((.target | if type == "array" then . else [.] end) | index("production")) | .key] | sort | join(", ")')"       || fail "Cannot read the variables of Vercel project $p (team $VERCEL_SCOPE)."
    summary "Vercel $p (production): $names"
  done
else
  summary "Vercel: VERCEL_TOKEN / VERCEL_SCOPE not available, FIREBASE_SERVICE_ACCOUNT is not set on the projects."
fi
[[ "$mode" == "plan" ]] && { echo "Plan only: nothing was changed."; exit 0; }

# --- Vault (values passed as psql variables, never on the command line) ----------------------------------------
psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -1 \
  -v firebase="$FIREBASE_SERVICE_ACCOUNT" -v send_url="https://$PROD_REF.supabase.co/functions/v1/send-push" \
  -v send_secret="$SEND_PUSH_SECRET" -v panel_secret="$PANEL_PUSH_SECRET" \
  -v vendor_url="https://$VENDOR_HOST/api/v1/vendor/push/hook" -v admin_url="https://$ADMIN_HOST/api/v1/admin/push/hook" <<'SQL'
create temp table wanted (name text primary key, value text not null) on commit drop;
insert into wanted values
  ('firebase_service_account', :'firebase'), ('send_push_url', :'send_url'), ('send_push_webhook_secret', :'send_secret'),
  ('panel_push_secret', :'panel_secret'), ('panel_push_vendor_url', :'vendor_url'), ('panel_push_admin_url', :'admin_url');
select vault.update_secret(s.id, w.value) from wanted w join vault.secrets s on s.name = w.name;
select vault.create_secret(w.value, w.name) from wanted w where not exists (select 1 from vault.secrets s where s.name = w.name);
SQL
summary "Vault: $(psql "$DB_URL" -X -At -c "select count(*) from vault.secrets where name in ('firebase_service_account','send_push_url','send_push_webhook_secret','panel_push_secret','panel_push_vendor_url','panel_push_admin_url')")/6 secrets present"

# --- Edge functions -------------------------------------------------------------------------------------------
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/supabase"
cp -r "$schema/supabase/functions" "$work/supabase/functions"
printf 'project_id = "washup-production"\n' > "$work/supabase/config.toml"
for f in "${functions[@]}"; do
  echo "::group::deploy $f"
  supabase functions deploy "$f" --project-ref "$PROD_REF" --workdir "$work" --no-verify-jwt --use-api --yes
  echo "::endgroup::"
  summary "Deployed \`$f\`"
done

# --- Vercel: the portals send FCM themselves (pg/fcm.ts) ----------------------------------------------------------
if [[ -n "${VERCEL_TOKEN:-}" && -n "${VERCEL_SCOPE:-}" ]]; then
  body="$(FB="$FIREBASE_SERVICE_ACCOUNT" jq -n '[{key: "FIREBASE_SERVICE_ACCOUNT", value: env.FB, type: "encrypted", target: ["production"]}]')"
  for p in $VERCEL_PROJECTS; do
    vercel_api -X POST "https://api.vercel.com/v10/projects/$p/env?slug=$VERCEL_SCOPE&upsert=true" --data "$body" > /dev/null       || fail "Setting FIREBASE_SERVICE_ACCOUNT on $p failed."
    summary "Vercel $p: FIREBASE_SERVICE_ACCOUNT set (takes effect on the next production deploy)"
  done
fi
