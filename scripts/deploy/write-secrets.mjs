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

const out = process.argv[2];
if (!out) {
  console.error("usage: write-secrets.mjs <output.json>");
  process.exit(2);
}

const secrets = {};
const missing = [];
for (const [workerName, envName] of Object.entries(SECRET_MAP)) {
  const value = process.env[envName];
  if (!value) missing.push(envName);
  else secrets[workerName] = value;
}
if (missing.length) {
  console.error(`::error::missing repo secrets: ${missing.join(", ")}`);
  process.exit(1);
}

// "wx": fail if the file already exists; mode applies on creation.
const fd = openSync(out, "wx", 0o600);
writeSync(fd, JSON.stringify(secrets));
closeSync(fd);
console.log(`wrote ${Object.keys(secrets).length} secrets (${Object.keys(secrets).join(", ")}) to ${out}`);
