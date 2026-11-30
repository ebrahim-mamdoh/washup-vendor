# WASH UP — Release procedure (stage → production)

One branch per environment, the same in every web repo. Nothing reaches an environment except through these
pipelines. No secrets in this file. Pattern taken from Madrasty (`deploy-stage.yml` + `production-db.yml`), adapted:
the schema lives in another repo, and production is on a different account.

## 0. Environment map

| | **stage** | **production** |
|---|---|---|
| Git branch (vendor, super-admin, website) | `stage` | `main` |
| Supabase | `tbcmgdwzarfdgzzmmele` (the old "production"; the store builds of both apps still use it) | `euvtntyurffaeetyifrz` (account washup.eg@gmail.com) |
| Vercel | personal account (today's projects: `washup-vendor.vercel.app`, `washup-eg.vercel.app`, the Super Admin) | team `washup2` (account washup.eg@gmail.com), `*.vercel.app` hosts for now |
| Schema (CarZoneApp `supabase/migrations`) | branch `stage` of CarZoneApp, applied automatically by every vendor stage release | only the files approved in `db/production/approved-migrations.sha256`, applied by a `prod-db-apply-*` tag |
| Search engines | website sends `X-Robots-Tag: noindex` (`SITE_NOINDEX=1`) | indexed |

Work happens on `ebrahim`. `ebrahim` → `stage` → `main`, always normal merges, never force-push.
Vercel's own Git builds of `main` and `stage` are off (`vercel.json`); other branches still get Preview builds on
the personal account (stage data).

### Pipelines

| Repo | Workflow | Trigger | Does |
|---|---|---|---|
| washup-vendor | `deploy.yml` | push `stage` | CI → **migrate stage DB** (`db-deploy.yml` apply) → Vercel stage → check the host's CSP names `tbcm…` |
| washup-vendor | `deploy.yml` | push `main` | CI → **production DB must have every approved migration** (`check`) → Vercel production → CSP names `euvt…` |
| washup-vendor | `db-deploy.yml` | tag `prod-db-plan-<YYYYMMDD>-<n>` | production: guards + every pending migration replayed in one transaction, **rolled back** |
| washup-vendor | `db-deploy.yml` | tag `prod-db-apply-<YYYYMMDD>-<n>` | production: guards + replay + apply (each file in its own transaction with its history row) |
| washup-vendor | `db-deploy.yml` | Actions → Database → Run workflow | stage plan / apply, any check (production apply is refused here) |
| washup-superadmin, wash-up.com | `deploy.yml` | push `stage` / `main` | CI → variables guard → Vercel → host check |

Guards (`scripts/db/db-deploy.sh`): `DB_URL` must name the target's project and never the other one; production
runs only the manifest's files, byte-identical, from the approved commit, and the manifest must list every
migration of that commit; a version recorded on the database but unknown locally stops everything; a pending file
older than the newest applied one stops everything; an empty history is accepted only on an empty production
database (first initialization). The Vercel jobs refuse to build when the project's `SUPABASE_URL` /
`DATABASE_URL` belong to the other environment, when `CARZEN_DATA_SOURCE` is not `supabase`, or when demo logins
are switched on in production.

## 1. One-time setup

Owner-only steps are marked **(owner)**: they need a password, a token or an account the assistant must never
handle. Paste tokens only into GitHub's or Vercel's own forms or `gh secret set` (it prompts; never on the command
line, never in chat).

**Done on 2026-11-30 by the assistant:** GitHub Environments `stage` / `production` with branch/tag policies and the
variables below in all three repos; CarZoneApp branch `stage`. **One owner command does the rest of §1.2–1.3:**
`node scripts/release/setup-secrets.mjs` (from washup-vendor). It asks for the two Vercel tokens, the two database
URIs (offers the stage one from `vendor/.env`), the production publishable / secret keys and a Supabase access token
of washup.eg@gmail.com, with hidden input; then it sets every GitHub secret, creates the three `washup2` projects
(Next.js, functions in `dub1`), copies the stage variables to them with every database / Supabase / push value
replaced, generates the two push secrets and sets `SITE_NOINDEX=1` on the stage website. It prints names only.

### 1.1 Supabase production `euvtntyurffaeetyifrz`
1. **(owner)** Dashboard → Connect → **Session pooler** URI (port 5432, user `postgres.euvtntyurffaeetyifrz`).
   GitHub runners have no IPv6, so never the direct `db.<ref>` host.
2. Database: initialized by the pipeline (§3), never by hand.
3. Not part of the schema — set on production after the first apply (see the baseline header):
   Vault secrets `firebase_service_account`, `panel_push_admin_url`, `panel_push_secret`, `panel_push_vendor_url`,
   `send_push_url`, `send_push_webhook_secret`; Auth settings (providers, SMS, Site URL / redirect URLs, leaked-password
   protection); edge functions `send-push` (`--no-verify-jwt`), `send-sms-whatsapp`, `share-wash` and their secrets;
   storage objects (`legal` pages); reference data (countries, areas, catalogs, settings — to be prepared as a
   reviewed script from stage, never the demo `seed-parts/`).

### 1.2 Vercel
- **(owner)** Personal account → Account Settings → Tokens → token scoped to the personal team (expiry ≤ 1 year).
- **(owner)** washup.eg@gmail.com → Account Settings → Tokens → token scoped to team `washup2`.
- Production projects on `washup2` (suggested names `washup-partner`, `washup-admin`, `washup-site`): the first
  `main` deploy creates the project when it does not exist (`vercel link`), then stops at the variables guard until
  the variables are set. Or create them first in the dashboard.
- **(owner)** Production variables per project (Settings → Environment Variables → Production). Leave
  `SUPABASE_URL` as a normal (not Sensitive) variable: the guard reads it.
  - portals: `CARZEN_DATA_SOURCE=supabase`, `DATABASE_URL` (production session pooler), `DATABASE_POOL_MAX=1`,
    `SUPABASE_URL=https://euvtntyurffaeetyifrz.supabase.co`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`,
    `PUSH_WEBHOOK_SECRET` (same value as Vault `panel_push_secret`), `FIREBASE_SERVICE_ACCOUNT`, the
    `NEXT_PUBLIC_FIREBASE_*` / `NEXT_PUBLIC_GOOGLE_MAPS_*` values, `TZ`, `TRUSTED_CLIENT_IP_HEADER` as on stage.
    **Never** `NEXT_PUBLIC_SHOW_DEMO_LOGINS`. `CARZEN_DB_TENANT_ROLE` only after its rollout on stage (GAP-027).
  - website: `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_VENDOR_PORTAL_URL` / `NEXT_PUBLIC_VENDOR_REGISTER_URL` (the
    production partner portal), store links, contact e-mails. No `SITE_NOINDEX`.
- **(owner)** Stage website project (personal): add `SITE_NOINDEX=1` (Production scope).

### 1.3 GitHub (washup-vendor, washup-superadmin, wash-up.com)
Each repo: Settings → Environments → `stage` and `production`.

| Environment | Deployment branches and tags | Secrets **(owner)** | Variables |
|---|---|---|---|
| `stage` | branch `stage` (vendor also: any branch, for Run workflow) | `VERCEL_TOKEN` (personal); vendor: `DB_URL` (stage session pooler) | `VERCEL_SCOPE` (personal team slug), `VERCEL_PROJECT` (existing project), `APP_HOST` |
| `production` | branch `main`; vendor also tags `prod-*` | `VERCEL_TOKEN` (washup2); vendor: `DB_URL` (production session pooler) | `VERCEL_SCOPE=washup2`, `VERCEL_PROJECT`, `APP_HOST` |

Recommended: `production` → Required reviewers → `ebrahim-mamdoh` (free for public repos): every production deploy
and every `prod-db-*` run then waits for one click in GitHub.
Optional (vendor): variable `SCHEMA_STAGE_REF` if stage should follow a CarZoneApp branch other than `stage`.

### 1.4 CarZoneApp
Branch `stage` (from `ebrahim`): the schema stage receives. Abdallah's `master` is not used by the pipeline.

## 2. Release to stage ("ارفع stage")

1. Schema changed? Merge it into CarZoneApp `stage` and push (CarZoneApp `db.yml` checks the folder).
2. washup-vendor: `git checkout stage && git merge ebrahim && git push origin stage` → watch Actions → Deploy:
   CI, **Database stage apply** (summary lists what was applied), Vercel stage, CSP check. If the database job fails,
   nothing was deployed.
3. Then washup-superadmin and wash-up.com the same way (after vendor, so the schema is already there).
4. Smoke test the stage hosts (and the store apps, which use stage today).

Database only (no web change): Actions → Database → Run workflow → `stage` / `plan`, then `apply`.

## 3. Release to production ("ارفع production") — needs the owner's go each time

1. Everything is on stage and was checked there.
2. Approve the schema (only when it changed): `node scripts/db/approve-production.mjs` (default: CarZoneApp
   `origin/stage`, which must be pushed), review the diff of `db/production/approved-migrations.sha256`, commit it on
   `ebrahim` and release it to `stage` (§2). Call that washup-vendor commit `<c>`.
3. Database plan: `git tag prod-db-plan-20261201-1 <c> && git push origin prod-db-plan-20261201-1`, then read the
   run summary (pending list, rolled-back replay OK). Nothing changes.
4. With the owner's go: `git tag prod-db-apply-20261201-1 <c> && git push origin prod-db-apply-20261201-1`.
5. Web, vendor first: `git checkout main && git merge stage && git push origin main` in washup-vendor (its `check`
   refuses to deploy while production misses an approved migration), then the same in washup-superadmin and
   wash-up.com.
6. Smoke test production. Record what went out (commits, migration versions) in the handoff.

First production initialization = steps 2–4 on an empty database: the guard checks it is empty, the plan replays the
baseline for real and rolls it back, apply records every version. Then, still before step 5:

- Reference data: tags `prod-data-plan-<date>-<n>` then `prod-data-apply-<date>-<n>` copy countries, areas, amenities,
  service categories, admin role permissions and platform settings from stage (only rows production does not have;
  never business data).
- Configuration: tags `prod-config-plan-…` / `prod-config-apply-…` create the Vault secrets (push URLs point at
  `washup-partners` / `washup-admin-eg`) and deploy the edge functions `send-push`, `share-wash`, `send-sms-whatsapp`.
- First Super Admin: **(owner)** Supabase production → Authentication → Add user → Create new user (e-mail +
  password, auto-confirm). Then in the SQL editor:
  `insert into public.admin_users (user_id, name, email, role) select id, 'WashUp Admin', email, 'super' from auth.users where email = '<that e-mail>';`
- Still manual until the production mobile builds exist: Auth phone / SMS hook (`send-sms-whatsapp` needs
  `WAPILOT_*` and `SEND_SMS_HOOK_SECRET`), Site URL / redirect URLs, leaked-password protection, `legal` storage files.

### Release log
- **2026-11-30 — first production initialization.** Secrets set by `setup-secrets.mjs`. Stage: vendor `bbc5e35`,
  super-admin `cf56886`, website `7b88426` (stage DB got `20261130120000`). Production DB: tags
  `prod-db-apply-20261130-1` (6 migrations, CarZoneApp `0b57c68`), `prod-data-apply-20261130-1` (22 countries, 8 areas,
  6 amenities, 4 categories, 68 permissions, 5 settings), `prod-config-apply-20261130-2` (Vault 6/6, `send-push`,
  `share-wash`, `send-sms-whatsapp`; `FIREBASE_SERVICE_ACCOUNT` taken from the stage Vault and set on both production
  portals). `main` = same commits: https://washup-partners.vercel.app, https://washup-admin-eg.vercel.app,
  https://washup-egypt.vercel.app (all 200, production refs only). Open: first Super Admin (no auth user yet).
- The stage Vercel projects keep their variables Sensitive (`vercel pull` shows `[SENSITIVE]`): the stage guard
  reports them instead of failing; production variables are readable and fully checked.

## 4. Rollback

- Web: Vercel → project → Deployments → previous deployment → **Instant Rollback** (or `vercel rollback`), then fix
  forward on `stage`.
- Database: migrations are forward-only. Write a new migration that undoes the change, release it through stage, then
  production. Never edit or delete a recorded migration.

## 5. Not covered yet

- **Mobile apps:** both apps hard-code the stage endpoints (customer app `supabase_constants.dart`,
  `deep_link_service.dart`; owner app `api_client.dart` → `washup-vendor.vercel.app`). Production builds need
  `--dart-define` flavors (stage / production URLs and keys) — Abdallah's repos.
- Edge-function deploys and Vault / Auth settings are manual (§1.1).
- Custom domains: `*.vercel.app` for now.
