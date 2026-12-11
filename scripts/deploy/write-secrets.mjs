#!/usr/bin/env node
// Writes the Worker secrets as a JSON file (mode 600) for `wrangler deploy --secrets-file`,
// so the secrets ship atomically with the new version. Values come from the environment
// (GitHub repo secrets) and are never printed. JSON is used instead of .env because wrangler
// expands $VAR in dotenv files but takes JSON values literally.
//
//   node scripts/deploy/write-secrets.mjs <output.json>
//
import { closeSync, openSync, writeSync } from "node:fs";

// Worker secret name <- environment variable (repo secret) name:
export const SECRET_MAP = {
  GH_OAUTH_CLIENT_SECRET: "GH_OAUTH_CLIENT_SECRET",
  GOOGLE_OAUTH_CLIENT_SECRET: "GOOGLE_OAUTH_CLIENT_SECRET",
  SESSION_SECRET: "SESSION_SECRET",
};
// Always required. Of the two login providers at least one is required (GitHub alone is
// the recommended setup); a missing optional secret is skipped, and that login is hidden.
export const REQUIRED = ["SESSION_SECRET"];
export const LOGIN_SECRETS = ["GH_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_CLIENT_SECRET"];

const out = process.argv[2];
if (!out) {
  console.error("usage: write-secrets.mjs <output.json>");
  process.exit(2);
}

const secrets = {};
const skipped = [];
for (const [workerName, envName] of Object.entries(SECRET_MAP)) {
  const value = process.env[envName];
  if (value) secrets[workerName] = value;
  else skipped.push(envName);
}
const missingRequired = REQUIRED.filter((n) => !process.env[SECRET_MAP[n]]);
if (missingRequired.length) {
  console.error(`::error::missing repo secrets: ${missingRequired.join(", ")}`);
  process.exit(1);
}
if (!LOGIN_SECRETS.some((n) => process.env[SECRET_MAP[n]])) {
  console.error(`::error::set at least one of ${LOGIN_SECRETS.join(" / ")} (otherwise nobody can sign in)`);
  process.exit(1);
}
for (const n of skipped) {
  console.log(`::warning::${n} is not set: skipped (that login stays hidden; a value uploaded earlier is kept by wrangler)`);
}

// "wx": fail if the file already exists; mode applies on creation.
const fd = openSync(out, "wx", 0o600);
writeSync(fd, JSON.stringify(secrets));
closeSync(fd);
console.log(`wrote ${Object.keys(secrets).length} secrets (${Object.keys(secrets).join(", ")}) to ${out}`);
