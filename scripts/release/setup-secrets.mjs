#!/usr/bin/env node
// One-time setup of every secret the stage / production pipelines need (docs/RELEASE.md §1). Run by the OWNER in
// a terminal; it asks for each token / connection string with hidden input and never prints a value.
//
//   node scripts/release/setup-secrets.mjs
//
// Needs: Node 20+, GitHub CLI logged in as an admin of the three repos (`gh auth status`).
// What it does:
//   GitHub  - Environment secrets: VERCEL_TOKEN (3 repos x stage/production); washup-vendor: DB_URL (stage and
//             production), and in production STAGE_DB_URL (reference-data copy), SUPABASE_ACCESS_TOKEN,
//             FIREBASE_SERVICE_ACCOUNT, PANEL_PUSH_SECRET, SEND_PUSH_SECRET (the last two generated here).
//   Vercel  - creates the production projects on team washup2 (Next.js, functions in dub1 next to Supabase eu-west-1),
//             copies the stage projects' Production variables to them with every database / Supabase / push value
//             replaced by the production one, and sets SITE_NOINDEX=1 on the stage website.
// Safe to run again: secrets and variables are overwritten with the new values, projects are reused.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function localEnv(file, key) {
  if (!existsSync(file)) return "";
  const line = readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim().replace(/^["']|["']$/g, "") : "";
}

async function askPlain(question) {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer.trim();
}

const STAGE_REF = "tbcmgdwzarfdgzzmmele";
const PROD_REF = "euvtntyurffaeetyifrz";
const STAGE_TEAM = "ebrahim-mamdouh-s-projects";
const PROD_TEAM = "washup2";
const OWNER = "ebrahim-mamdoh";
const APPS = [
  { repo: "washup-vendor", stage: "washup-vendor", prod: "washup-partners", kind: "portal" },
  { repo: "washup-superadmin", stage: "washup-superadmin", prod: "washup-admin-eg", kind: "portal" },
  { repo: "wash-up.com", stage: "washup-website", prod: "washup-egypt", kind: "site" },
];
const STAGE_HOSTS = ["washup-vendor.vercel.app", "washup-superadmin.vercel.app", "washup-eg.vercel.app"];
// Never copied from stage to production: replaced below or environment-specific.
const PORTAL_SKIP = new Set([
  "DATABASE_URL", "DATABASE_POOL_MAX", "SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY",
  "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ACCESS_TOKEN", "PUSH_WEBHOOK_SECRET", "NEXT_PUBLIC_SHOW_DEMO_LOGINS",
  "CARZEN_DB_TENANT_ROLE", "CARZEN_DB_FILE", "CARZEN_DATA_SOURCE", "MOCK_API_LATENCY", "NEXT_PUBLIC_API_URL",
]);
const SITE_SKIP = new Set(["SITE_NOINDEX", "NEXT_PUBLIC_SITE_URL", "NEXT_PUBLIC_VENDOR_PORTAL_URL", "NEXT_PUBLIC_VENDOR_REGISTER_URL"]);

const done = [];
const todo = [];

function ask(question) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    stdout.write(question);
    let value = "";
    const raw = stdin.isTTY;
    if (raw) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.removeListener("data", onData);
          if (raw) stdin.setRawMode(false);
          stdin.pause();
          stdout.write("\n");
          return resolve(value.trim());
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
      stdout.write(`\r${question}${"*".repeat(Math.min(value.length, 40))}`);
    };
    stdin.on("data", onData);
  });
}

async function askValid(question, check) {
  for (;;) {
    const v = await ask(question);
    const problem = check(v);
    if (!problem) return v;
    console.log(`  ✗ ${problem}`);
  }
}

function ghSecret(repo, env, name, value) {
  execFileSync("gh", ["secret", "set", name, "--env", env, "-R", `${OWNER}/${repo}`], { input: value, stdio: ["pipe", "ignore", "inherit"] });
  done.push(`GitHub ${repo} [${env}] secret ${name}`);
}

async function vercel(token, method, path, body) {
  const res = await fetch(`https://api.vercel.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function teamId(token, slug) {
  const { status, json } = await vercel(token, "GET", `/v2/teams?limit=100`);
  if (status !== 200) throw new Error(`Vercel token rejected (${status}: ${json?.error?.message ?? ""})`);
  const team = (json.teams ?? []).find((t) => t.slug === slug);
  if (!team) throw new Error(`this token cannot reach team "${slug}" (create it with that team in its scope)`);
  return team.id;
}

// Production-target variables of a project, with values (empty for Sensitive ones, which cannot be read back).
async function productionVars(token, team, project) {
  const { status, json } = await vercel(token, "GET", `/v10/projects/${project}/env?teamId=${team}`);
  if (status !== 200) throw new Error(`cannot read variables of ${project} (${status})`);
  const out = new Map();
  for (const e of json.envs ?? []) {
    const targets = Array.isArray(e.target) ? e.target : [e.target];
    if (!targets.includes("production")) continue;
    const one = await vercel(token, "GET", `/v1/projects/${project}/env/${e.id}?teamId=${team}`);
    out.set(e.key, { value: one.json?.value ?? "", sensitive: e.type === "sensitive" || !one.json?.value });
  }
  return out;
}

async function setVars(token, team, project, vars, label) {
  const body = Object.entries(vars).map(([key, value]) => ({ key, value, type: "encrypted", target: ["production"] }));
  if (!body.length) return;
  const { status, json } = await vercel(token, "POST", `/v10/projects/${project}/env?teamId=${team}&upsert=true`, body);
  if (status >= 300) throw new Error(`setting variables on ${project} failed (${status}: ${json?.error?.message ?? ""})`);
  done.push(`Vercel ${label} ${project}: ${Object.keys(vars).sort().join(", ")}`);
}

async function ensureProject(token, team, name) {
  const got = await vercel(token, "GET", `/v9/projects/${name}?teamId=${team}`);
  if (got.status === 200) {
    await vercel(token, "PATCH", `/v9/projects/${name}?teamId=${team}`, { framework: "nextjs", serverlessFunctionRegion: "dub1" });
    done.push(`Vercel ${PROD_TEAM}/${name}: exists (Next.js, region dub1)`);
    return;
  }
  const { status, json } = await vercel(token, "POST", `/v11/projects?teamId=${team}`, {
    name,
    framework: "nextjs",
    serverlessFunctionRegion: "dub1",
  });
  if (status >= 300) throw new Error(`creating ${name} failed (${status}: ${json?.error?.message ?? ""})`);
  done.push(`Vercel ${PROD_TEAM}/${name}: created (Next.js, region dub1)`);
}

const pointsAtStage = (v) => v.includes(STAGE_REF) || STAGE_HOSTS.some((h) => v.includes(h));

async function main() {
  try {
    execFileSync("gh", ["auth", "status"], { stdio: "ignore" });
  } catch {
    console.error("GitHub CLI is not logged in: run `gh auth login` first.");
    process.exit(1);
  }
  console.log("WASH UP — stage / production secrets. Input is hidden. Paste each value, then Enter.\n");

  let stageToken = "";
  let stageTeam = "";
  const envToken = process.env.VERCEL_TOKEN ?? "";
  if (envToken) {
    const id = await teamId(envToken, STAGE_TEAM).catch(() => "");
    if (id && /^y?$/i.test(await askPlain(`1/7 VERCEL_TOKEN on this machine reaches ${STAGE_TEAM}. Use it? [Y/n] `))) {
      stageToken = envToken;
      stageTeam = id;
    }
  }
  if (!stageToken) {
    stageToken = await askValid(`1/7 Vercel token of your PERSONAL account (scope ${STAGE_TEAM}): `, (v) => (v.length > 10 ? null : "empty"));
    stageTeam = await teamId(stageToken, STAGE_TEAM).catch((e) => (console.error(`  ✗ ${e.message}`), process.exit(1)));
  }
  const prodToken = await askValid(`2/7 Vercel token of washup.eg@gmail.com (scope ${PROD_TEAM}): `, (v) => (v.length > 10 ? null : "empty"));
  const prodTeam = await teamId(prodToken, PROD_TEAM).catch((e) => (console.error(`  ✗ ${e.message}`), process.exit(1)));
  const uri = (ref, other) => (v) =>
    !/^postgres(ql)?:\/\//.test(v) ? "must start with postgresql://"
    : !v.includes(`postgres.${ref}`) ? `must be the Session pooler URI of ${ref} (user postgres.${ref})`
    : v.includes(other) ? "names the other project"
    : v.includes("[YOUR-PASSWORD]") ? "replace [YOUR-PASSWORD] with the database password"
    : null;
  // A password with # @ / ? : breaks the URI (everything after # is dropped): percent-encode it, keep %xx as is.
  const encodePassword = (v) => {
    const m = /^(postgres(?:ql)?:\/\/[^:/@]+:)(.*)@([^@]+)$/.exec(v.trim());
    if (!m) return v.trim();
    let pass = m[2];
    try { pass = decodeURIComponent(pass); } catch { /* raw password containing % */ }
    return `${m[1]}${encodeURIComponent(pass)}@${m[3]}`;
  };
  // The local portal .env already holds the stage (old production) session-pooler URI.
  const local = localEnv(join(ROOT, ".env"), "DATABASE_URL");
  let stageDb = "";
  if (local && !uri(STAGE_REF, PROD_REF)(local) && /^y?$/i.test(await askPlain(`3/7 vendor/.env has the stage database URI (${STAGE_REF}). Use it? [Y/n] `))) stageDb = encodePassword(local);
  if (!stageDb) stageDb = encodePassword(await askValid(`3/7 STAGE database URI (Supabase ${STAGE_REF} → Connect → Session pooler): `, uri(STAGE_REF, PROD_REF)));
  const prodDb = encodePassword(await askValid(`4/7 PRODUCTION database URI (Supabase ${PROD_REF} → Connect → Session pooler): `, uri(PROD_REF, STAGE_REF)));
  const prodPublishable = await askValid("5/7 PRODUCTION publishable key (Settings → API Keys, sb_publishable_…): ", (v) => (v.startsWith("sb_publishable_") ? null : "must start with sb_publishable_"));
  const prodSecret = await askValid("6/7 PRODUCTION secret key (Settings → API Keys, sb_secret_…): ", (v) => (v.startsWith("sb_secret_") ? null : "must start with sb_secret_"));
  const accessToken = await askValid("7/7 Supabase ACCESS TOKEN of washup.eg@gmail.com (Account → Access Tokens, sbp_…): ", (v) => (v.startsWith("sbp_") ? null : "must start with sbp_"));

  const panelPushSecret = randomBytes(32).toString("hex");
  const sendPushSecret = randomBytes(32).toString("hex");

  console.log("\nVercel …");
  const stageVendor = await productionVars(stageToken, stageTeam, "washup-vendor");
  const firebase = stageVendor.get("FIREBASE_SERVICE_ACCOUNT")?.value ?? "";
  if (!firebase) todo.push("FIREBASE_SERVICE_ACCOUNT is not readable on the stage portal (Sensitive?): set it by hand on both production portals and as the GitHub secret FIREBASE_SERVICE_ACCOUNT (washup-vendor, production).");

  for (const app of APPS) {
    await ensureProject(prodToken, prodTeam, app.prod);
    const stageVars = app.repo === "washup-vendor" ? stageVendor : await productionVars(stageToken, stageTeam, app.stage);
    const skip = app.kind === "portal" ? PORTAL_SKIP : SITE_SKIP;
    const copy = {};
    for (const [key, { value, sensitive }] of stageVars) {
      if (skip.has(key) || key.startsWith("VERCEL_") || key.startsWith("TURBO_")) continue;
      if (sensitive) { todo.push(`${app.prod}: ${key} is Sensitive on stage, set it by hand (Production).`); continue; }
      if (pointsAtStage(value)) { todo.push(`${app.prod}: ${key} points at stage, set the production value by hand.`); continue; }
      copy[key] = value;
    }
    if (app.kind === "portal") {
      Object.assign(copy, {
        CARZEN_DATA_SOURCE: "supabase",
        DATABASE_URL: prodDb,
        DATABASE_POOL_MAX: "1",
        SUPABASE_URL: `https://${PROD_REF}.supabase.co`,
        SUPABASE_PUBLISHABLE_KEY: prodPublishable,
        SUPABASE_SECRET_KEY: prodSecret,
        PUSH_WEBHOOK_SECRET: panelPushSecret,
      });
    } else {
      Object.assign(copy, {
        NEXT_PUBLIC_SITE_URL: "https://washup-egypt.vercel.app",
        NEXT_PUBLIC_VENDOR_PORTAL_URL: "https://washup-partners.vercel.app",
      });
    }
    await setVars(prodToken, prodTeam, app.prod, copy, PROD_TEAM);
  }
  await setVars(stageToken, stageTeam, "washup-website", { SITE_NOINDEX: "1" }, STAGE_TEAM);

  console.log("GitHub …");
  for (const app of APPS) {
    ghSecret(app.repo, "stage", "VERCEL_TOKEN", stageToken);
    ghSecret(app.repo, "production", "VERCEL_TOKEN", prodToken);
  }
  ghSecret("washup-vendor", "stage", "DB_URL", stageDb);
  ghSecret("washup-vendor", "production", "DB_URL", prodDb);
  ghSecret("washup-vendor", "production", "STAGE_DB_URL", stageDb);
  ghSecret("washup-vendor", "production", "SUPABASE_ACCESS_TOKEN", accessToken);
  ghSecret("washup-vendor", "production", "PANEL_PUSH_SECRET", panelPushSecret);
  ghSecret("washup-vendor", "production", "SEND_PUSH_SECRET", sendPushSecret);
  if (firebase) ghSecret("washup-vendor", "production", "FIREBASE_SERVICE_ACCOUNT", firebase);

  console.log("\nDone (names only, no values):");
  for (const d of done) console.log(`  ✓ ${d}`);
  if (todo.length) {
    console.log("\nStill to do by hand:");
    for (const t of todo) console.log(`  • ${t}`);
  }
}

main().catch((e) => {
  console.error(`\nStopped: ${e.message}`);
  process.exit(1);
});
