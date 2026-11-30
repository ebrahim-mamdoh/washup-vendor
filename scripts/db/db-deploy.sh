#!/usr/bin/env bash
# Applies the WASH UP schema migrations to one environment. Runs only from the "Database" GitHub Actions workflow
# (.github/workflows/db-deploy.yml), never from a laptop. Procedure: docs/RELEASE.md.
#
#   DB_URL=<session-pooler URI> bash scripts/db/db-deploy.sh <stage|production> <plan|apply|check> <schema-checkout>
#
# <schema-checkout> is a checkout of the schema repo (abdallahalnagar188/CarZoneApp): its supabase/migrations
# folder is the only schema history (GAP-007).
#
#   plan : guards, the list of pending migrations, then all of them replayed in ONE transaction that is rolled
#          back (real SQL, nothing kept).
#   apply: plan, then each pending migration in its own transaction together with its schema_migrations row.
#   check: guards and "nothing pending" (read-only; the production web deploy runs it before going live).
#
# Guards (any failure stops before the database is changed):
#   - DB_URL names the target's project ref and never the other environment's;
#   - production: only the files listed in db/production/approved-migrations.sha256, byte-identical, from the
#     reviewed commit, and the manifest lists every migration of that commit;
#   - every version already recorded on the database is known locally (no foreign history), and nothing pending
#     is older than the newest recorded version (no out-of-order history);
#   - an empty history is accepted only on production and only when the database is empty (first initialization).
# Needs: psql, node, sha256sum, git.
set -euo pipefail

target="${1:-}"
mode="${2:-}"
schema="${3:-}"
[[ "$target" == "stage" || "$target" == "production" ]] || { echo "usage: $0 stage|production plan|apply|check <schema-checkout>" >&2; exit 2; }
[[ "$mode" == "plan" || "$mode" == "apply" || "$mode" == "check" ]] || { echo "usage: $0 stage|production plan|apply|check <schema-checkout>" >&2; exit 2; }
[[ -d "$schema/supabase/migrations" ]] || { echo "::error::$schema/supabase/migrations not found" >&2; exit 2; }

here="$(cd "$(dirname "$0")/../.." && pwd)"
STAGE_REF="tbcmgdwzarfdgzzmmele"   # Supabase stage (personal account; was "production" until 2026-11-30)
PROD_REF="euvtntyurffaeetyifrz"    # Supabase production (washup.eg@gmail.com)
MANIFEST="$here/db/production/approved-migrations.sha256"

fail() { echo "::error title=Database ${target} ${mode} refused::$1"; exit 1; }
summary() { [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] && echo "$1" >> "$GITHUB_STEP_SUMMARY"; echo "$1"; }

# --- Target guard ---------------------------------------------------------------------------------------------
[[ -n "${DB_URL:-}" ]] || fail "DB_URL is missing (secret DB_URL of the GitHub Environment '$target')."
if [[ "$target" == "production" ]]; then want="$PROD_REF"; other="$STAGE_REF"; else want="$STAGE_REF"; other="$PROD_REF"; fi
[[ "$DB_URL" == *"$want"* ]] || fail "DB_URL does not point at the $target project $want."
[[ "$DB_URL" != *"$other"* ]] || fail "DB_URL mentions the other environment's project $other."
echo "Target: $target ($want), mode: $mode"

psql_q() { psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -At "$@"; }
psql --version

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# --- Local migrations -----------------------------------------------------------------------------------------
node "$schema/supabase/scripts/check-migrations.mjs"
migdir="$schema/supabase/migrations"
mapfile -t files < <(cd "$migdir" && ls -1 *.sql | sort)
[[ ${#files[@]} -gt 0 ]] || fail "No migrations in $migdir."

if [[ "$target" == "production" ]]; then
  [[ -f "$MANIFEST" ]] || fail "Missing $MANIFEST (node scripts/db/approve-production.mjs)."
  source_commit="$(sed -nE 's/^# source-commit: ([0-9a-f]{40})$/\1/p' "$MANIFEST")"
  [[ -n "$source_commit" ]] || fail "No '# source-commit:' line in the manifest."
  head="$(git -C "$schema" rev-parse HEAD)"
  [[ "$head" == "$source_commit" ]] || fail "Schema checkout is $head, the manifest approved $source_commit."
  # Production runs the files exactly as committed (git blobs), never the working tree.
  migdir="$work/approved"; mkdir -p "$migdir"
  approved=()
  while read -r hash file; do
    [[ -z "$hash" || "$hash" == \#* ]] && continue
    git -C "$schema" show "$source_commit:supabase/migrations/$file" > "$migdir/$file" 2>/dev/null \
      || fail "Approved migration $file is missing from $source_commit."
    [[ "$(sha256sum "$migdir/$file" | cut -d' ' -f1)" == "$hash" ]] || fail "$file differs from the approved version."
    approved+=("$file")
  done < "$MANIFEST"
  [[ "${approved[*]}" == "${files[*]}" ]] || fail "The manifest must list every migration of $source_commit, in order (re-run approve-production.mjs)."
  echo "Approved: ${#approved[@]} migration(s) from ${source_commit:0:7}"
fi

versions=()
for f in "${files[@]}"; do versions+=("${f%%_*}"); done

# --- Remote state guard ---------------------------------------------------------------------------------------
has_history="$(psql_q -c "select to_regclass('supabase_migrations.schema_migrations') is not null")" \
  || fail "Cannot reach the database (check DB_URL: session pooler URI, port 5432)."
remote=""
[[ "$has_history" == "t" ]] && remote="$(psql_q -c "select coalesce(string_agg(version, ' ' order by version), '') from supabase_migrations.schema_migrations")"
newest_remote=""
for v in $remote; do
  [[ " ${versions[*]} " == *" $v "* ]] || fail "Version $v is recorded on the database but is not in supabase/migrations; stop and review."
  newest_remote="$v"
done

pending=()
for f in "${files[@]}"; do
  v="${f%%_*}"
  [[ " $remote " == *" $v "* ]] && continue
  [[ -z "$newest_remote" || "$v" > "$newest_remote" ]] || fail "$f is older than the newest applied version $newest_remote (give it a later version)."
  pending+=("$f")
done

if [[ -z "$remote" ]]; then
  [[ "$target" == "production" ]] || fail "The stage database has no migration history; it must already hold the baseline."
  read -r tables users buckets <<<"$(psql_q -F ' ' -c "select
    (select count(*) from pg_tables where schemaname = 'public'),
    (select count(*) from auth.users),
    (select count(*) from storage.buckets)")"
  echo "First initialization: public tables=$tables, auth users=$users, buckets=$buckets"
  [[ "$tables" == "0" && "$users" == "0" && "$buckets" == "0" ]] || fail "History is empty but the database is not; refusing to initialize."
fi

summary "### Database $target — $mode"
summary "Applied: $(wc -w <<<"$remote" | tr -d ' ') · pending: ${#pending[@]}"
for f in "${pending[@]}"; do summary "- \`$f\`"; done

if [[ "$mode" == "check" ]]; then
  [[ ${#pending[@]} -eq 0 ]] || fail "${#pending[@]} migration(s) are not applied on $target yet. Apply them first (docs/RELEASE.md), then re-run this deploy."
  echo "OK: $target has every migration."
  exit 0
fi
[[ ${#pending[@]} -gt 0 ]] || { echo "Nothing to apply."; exit 0; }

history_ddl="create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text not null primary key, statements text[], name text);"

# --- Plan: replay every pending migration in one transaction, then roll it back ------------------------------
{
  echo "\\set ON_ERROR_STOP on"
  echo "begin;"
  echo "$history_ddl"
  for f in "${pending[@]}"; do
    echo "\\echo == $f"
    echo "\\i '$migdir/$f'"
    echo "reset all;"   # a migration may change search_path / timeouts for its own session
  done
  echo "rollback;"
} > "$work/replay.sql"
echo "::group::Rolled-back replay of ${#pending[@]} migration(s)"
psql "$DB_URL" -X -q -f "$work/replay.sql"
echo "::endgroup::"
summary "Rolled-back replay: OK"
[[ "$mode" == "plan" ]] && { echo "Plan only: nothing was changed."; exit 0; }

# --- Apply: one transaction per migration, recorded in the same transaction -----------------------------------
psql_q -c "$history_ddl"
for f in "${pending[@]}"; do
  v="${f%%_*}"; name="${f#*_}"; name="${name%.sql}"
  {
    echo "\\set ON_ERROR_STOP on"
    echo "\\i '$migdir/$f'"
    echo ";"
    echo "insert into supabase_migrations.schema_migrations (version, name) values ('$v', '$name');"
  } > "$work/apply.sql"
  echo "::group::apply $f"
  psql "$DB_URL" -X -q --single-transaction -f "$work/apply.sql"
  echo "::endgroup::"
  summary "Applied \`$f\`"
done

# --- Read-only verification -----------------------------------------------------------------------------------
echo "::group::Verification"
left="$(psql_q -c "select count(*) from supabase_migrations.schema_migrations")"
[[ "$left" == "${#versions[@]}" ]] || fail "Expected ${#versions[@]} recorded migrations, found $left."
psql "$DB_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
select count(*) filter (where not rowsecurity) as public_tables_without_rls, count(*) as public_tables
  from pg_tables where schemaname = 'public';
select count(*) as public_policies from pg_policies where schemaname = 'public';
select id, public, file_size_limit from storage.buckets order by id;
select jobname, schedule, active from cron.job order by jobname;
select extname, extversion from pg_extension order by extname;
SQL
echo "::endgroup::"
summary "Done: $left migration(s) recorded on $target."
