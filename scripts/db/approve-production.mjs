#!/usr/bin/env node
// Writes db/production/approved-migrations.sha256: the exact migration files the production database may receive
// (scripts/db/db-deploy.sh refuses anything else). Run it only after the migrations were applied on stage and the
// owner approved them for production (docs/RELEASE.md).
//
//   node scripts/db/approve-production.mjs [--schema-dir ../mobile-app/mobile-client] [--commit <sha|ref>]
//
// The commit (default: origin/stage of the schema repo) must already be pushed, because the workflow checks the
// schema repo out at exactly that commit. No dependencies.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA_REPO = "abdallahalnagar188/CarZoneApp";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const schemaDir = resolve(root, opt("--schema-dir", "../mobile-app/mobile-client"));
const ref = opt("--commit", "origin/stage");
const git = (...a) => execFileSync("git", ["-C", schemaDir, ...a], { encoding: "buffer", maxBuffer: 64 << 20 });

git("fetch", "--quiet", "origin");
const commit = git("rev-parse", `${ref}^{commit}`).toString().trim();
const onRemote = git("branch", "-r", "--contains", commit).toString().trim();
if (!onRemote) {
  console.error(`approve-production: ${commit} is not on any remote branch of ${SCHEMA_REPO}; push it first.`);
  process.exit(1);
}

const files = git("ls-tree", "--name-only", commit, "supabase/migrations/")
  .toString()
  .split("\n")
  .map((p) => p.trim().replace(/^supabase\/migrations\//, ""))
  .filter((f) => /^\d{14}_[a-z0-9_]+\.sql$/.test(f))
  .sort();
if (!files.length) {
  console.error(`approve-production: no migrations at ${commit}`);
  process.exit(1);
}

const lines = files.map((f) => {
  const hash = createHash("sha256").update(git("show", `${commit}:supabase/migrations/${f}`)).digest("hex");
  return `${hash}  ${f}`;
});

const out = join(root, "db", "production", "approved-migrations.sha256");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(
  out,
  [
    "# Migrations approved for the PRODUCTION database (Supabase euvtntyurffaeetyifrz). Procedure: docs/RELEASE.md.",
    "# scripts/db/db-deploy.sh applies exactly these files (byte-identical) from this commit of the schema repo.",
    `# schema-repo: ${SCHEMA_REPO}`,
    `# source-commit: ${commit}`,
    ...lines,
    "",
  ].join("\n"),
);
console.log(`approve-production: ${files.length} migration(s) from ${SCHEMA_REPO}@${commit.slice(0, 7)} → ${out}`);
for (const f of files) console.log(`  ${f}`);
