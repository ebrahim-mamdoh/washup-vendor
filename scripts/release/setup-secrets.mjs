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

// Hidden input: the prompt is written once, then one * per character (capped), never the value.
function ask(question) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    stdout.write(question);
    let value = "";
    let stars = 0;
    const raw = stdin.isTTY;
    if (raw) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      const chars = [...chunk];
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch === "\r" || ch === "\n") {
          stdin.removeListener("data", onData);
          if (raw) stdin.setRawMode(false);
          stdin.pause();
          let rest = chars.slice(i + 1).join("");
          if (ch === "\r" && rest.startsWith("\n")) rest = rest.slice(1);
          if (rest) stdin.unshift(rest);
          stdout.write("\n");
          return resolve(value.trim());
        }
        if (ch === "\u0003") {
          if (raw) stdin.setRawMode(false);
          stdout.write("\nCancelled.\n");
          process.exitCode = 130;
          stdin.removeListener("data", onData);
          stdin.pause();
          return resolve(null);
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          if (stars > value.length) { stdout.write("\b \b"); stars--; }
        } else {
          value += ch;
          if (stars < 40) { stdout.write("*"); stars++; }
        }
      }
    };
    stdin.on("data", onData);
  });
}

// Windows clipboard helpers: an empty answer reads the value just copied, then the clipboard is cleared.
function readClipboard() {
  if (process.platform !== "win32") return "";
  try {
    return execFileSync("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}
function clearClipboard() {
  if (process.platform !== "win32") return;
  try { execFileSync("powershell", ["-NoProfile", "-Command", "Set-Clipboard -Value ' '"], { stdio: "ignore" }); } catch { /* ignore */ }
}
function openPage(url) {
  if (!url) return;
  try {
    if (process.platform === "win32") execFileSync("cmd", ["/c", "start", "", url], { stdio: "ignore" });
    else execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore" });
  } catch { /* the URL is printed anyway */ }
}

// One step: show what to click, open the page, take the value (clipboard on Enter), check it, verify it online.
// A wrong value asks again; it never stops the script.
async function step({ title, how = [], url, check = (v) => (v ? null : "nothing copied"), verify }) {
  console.log(`\n=== ${title} ===`);
  for (const line of how) console.log(`   ${line}`);
  if (url) {
    console.log(`   page: ${url}`);
    openPage(url);
  }
  for (;;) {
    let v = await ask("   Copy it, come back here and press Enter: ");
    if (v === null) throw new Error("cancelled");
    if (!v) {
      v = readClipboard();
      if (v) clearClipboard();
    }
    let problem = check(v);
    if (!problem && verify) {
      process.stdout.write("   checking … ");
      problem = await verify(v).catch((e) => e.message);
      console.log(problem ? "no" : "ok");
    }
    if (!problem) return v;
    console.log(`   ✗ ${problem}. Try again.`);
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
  if (!team) {
    const seen = (json.teams ?? []).map((t) => t.slug).join(", ") || "none";
    throw new Error(`this token belongs to another account (it reaches: ${seen}), not "${slug}"`);
  }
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
    process.exitCode = 1;
    return;
  }
  console.log("WASH UP — stage / production secrets.");
  console.log("Each step opens a page in your browser. Click what it says, click Copy, come back here and press Enter.");
  console.log("The value is read from the clipboard, checked, and the clipboard is cleared. Nothing is shown on screen.");
  console.log("Steps 1-5 use the washup.eg@gmail.com account. Step 6 uses your personal Vercel account.");

  // --- 1. Vercel washup2 ---------------------------------------------------------------------------------------
  let prodTeam = "";
  const prodToken = await step({
    title: "1/6  Vercel token — account washup.eg@gmail.com",
    how: [
      "Signed in to Vercel as washup.eg@gmail.com.",
      "Create Token → name: github-production → Scope: the washup2 team → Expiration: 1 year → Create → Copy.",
    ],
    url: "https://vercel.com/account/settings/tokens",
    verify: async (v) => { prodTeam = await teamId(v, PROD_TEAM); return null; },
  });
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
  const canConnect = async (url) => {
    const { default: postgres } = await import("postgres");
    const sql = postgres(url, { max: 1, connect_timeout: 20, prepare: false, onnotice: () => {} });
    try {
      await sql`select 1`;
      return null;
    } catch (e) {
      return e?.code === "28P01" ? "wrong database password" : `cannot connect (${e?.code ?? e?.message ?? "error"})`;
    } finally {
      await sql.end({ timeout: 2 }).catch(() => {});
    }
  };

  // --- 2. Production database password --------------------------------------------------------------------------
  const PROD_POOLER = `@aws-1-eu-west-1.pooler.supabase.com:5432/postgres`;
  const toProdDb = (v) => (/^postgres(ql)?:\/\//.test(v) ? encodePassword(v) : `postgresql://postgres.${PROD_REF}:${encodeURIComponent(v)}${PROD_POOLER}`);
  const prodDbAnswer = await step({
    title: "2/6  Supabase production — database password",
    how: [
      "Reset database password → Generate a password → Copy → Reset password.",
      "(The old password was shared in chat, so a new one is needed.)",
    ],
    url: `https://supabase.com/dashboard/project/${PROD_REF}/database/settings`,
    check: (v) => (!v ? "nothing copied" : /^postgres(ql)?:\/\//.test(v) ? uri(PROD_REF, STAGE_REF)(v) : null),
    verify: (v) => canConnect(toProdDb(v)),
  });
  const prodDb = toProdDb(prodDbAnswer);

  // --- 3-4. Production API keys ---------------------------------------------------------------------------------
  const supabaseKeyWorks = async (key) => {
    const res = await fetch(`https://${PROD_REF}.supabase.co/auth/v1/settings`, { headers: { apikey: key } });
    return res.ok ? null : `Supabase rejected the key (${res.status})`;
  };
  const keysPage = `https://supabase.com/dashboard/project/${PROD_REF}/settings/api-keys`;
  const prodPublishable = await step({
    title: "3/6  Supabase production — publishable key",
    how: ["API Keys page → Publishable key → Copy (sb_publishable_…)."],
    url: keysPage,
    check: (v) => (v.startsWith("sb_publishable_") ? null : "that is not an sb_publishable_ key"),
    verify: supabaseKeyWorks,
  });
  const prodSecret = await step({
    title: "4/6  Supabase production — secret key",
    how: [
      "Same page → Secret keys → + New secret key → name: github → Create → Copy (sb_secret_…).",
      "After this script finishes, delete the old secret key there (it was shared in chat).",
    ],
    check: (v) => (v.startsWith("sb_secret_") ? null : "that is not an sb_secret_ key"),
    verify: supabaseKeyWorks,
  });

  // --- 5. Supabase access token ---------------------------------------------------------------------------------
  const accessToken = await step({
    title: "5/6  Supabase access token — account washup.eg@gmail.com",
    how: ["Generate new token → name: github → Generate → Copy (sbp_…)."],
    url: "https://supabase.com/dashboard/account/tokens",
    check: (v) => (v.startsWith("sbp_") ? null : "that is not an sbp_ token"),
    verify: async (v) => {
      const res = await fetch("https://api.supabase.com/v1/projects", { headers: { Authorization: `Bearer ${v}` } });
      if (!res.ok) return `Supabase rejected the token (${res.status})`;
      const projects = await res.json();
      return projects.some((p) => p.id === PROD_REF || p.ref === PROD_REF) ? null : "this token cannot see the production project";
    },
  });

  // --- 6. Vercel personal (stage) -------------------------------------------------------------------------------
  let stageToken = "";
  let stageTeam = "";
  if (process.env.VERCEL_TOKEN) {
    const id = await teamId(process.env.VERCEL_TOKEN, STAGE_TEAM).catch(() => "");
    if (id) { stageToken = process.env.VERCEL_TOKEN; stageTeam = id; console.log(`\n=== 6/6  Vercel personal: using VERCEL_TOKEN of this machine ===`); }
  }
  if (!stageToken) {
    stageToken = await step({
      title: "6/6  Vercel token — YOUR PERSONAL account (stage)",
      how: [
        "Switch Vercel to your personal account (log out of washup.eg, or use an incognito window).",
        `Create Token → name: github-stage → Scope: Ebrahim Mamdouh's projects → Expiration: 1 year → Create → Copy.`,
      ],
      url: "https://vercel.com/account/settings/tokens",
      verify: async (v) => { stageTeam = await teamId(v, STAGE_TEAM); return null; },
    });
  }

  // Stage database: the portal's local .env already holds it (session pooler of the stage project).
  let stageDb = encodePassword(localEnv(join(ROOT, ".env"), "DATABASE_URL"));
  if (!stageDb || uri(STAGE_REF, PROD_REF)(stageDb) || (await canConnect(stageDb))) {
    stageDb = encodePassword(await step({
      title: "Extra — stage database URI",
      how: [`Supabase ${STAGE_REF} → Connect → Session pooler → copy the URI with the password in it.`],
      check: uri(STAGE_REF, PROD_REF),
      verify: (v) => canConnect(encodePassword(v)),
    }));
  }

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
  process.exitCode = 1;
});
