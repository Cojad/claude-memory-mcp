#!/usr/bin/env node
// Finds (or creates) the Cloudflare resources the Worker binds to and writes their real ids
// into wrangler.jsonc. Meant for the GitHub Actions deploy job: the rewritten config stays in
// the CI workspace and is never committed. Idempotent: existing resources are reused by name.
//
//   CLOUDFLARE_API_TOKEN=... node scripts/deploy/ensure-resources.mjs [path/to/wrangler.jsonc]
//
// Resources (looked up by exact name):
//   D1  binding DB        -> database_name from the config (claude-memory)
//   KV  binding OAUTH_KV  -> namespace title "claude-memory-oauth"
// A binding that is not in the config is skipped. Any id already in the config (placeholder
// or not) is replaced by the id of the named resource.
//
// Env: CLOUDFLARE_API_TOKEN (required), CLOUDFLARE_ACCOUNT_ID (default: account_id in config),
//      CF_API_BASE (tests only; default https://api.cloudflare.com/client/v4).

import { experimental_patchConfig, experimental_readRawConfig } from "wrangler";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";

const KV_TITLES = { OAUTH_KV: "claude-memory-oauth" };

const configPath = resolve(process.argv[2] ?? "wrangler.jsonc");
const token = process.env.CLOUDFLARE_API_TOKEN;
const apiBase = process.env.CF_API_BASE ?? "https://api.cloudflare.com/client/v4";
if (!token) fail("CLOUDFLARE_API_TOKEN is not set.");

const { rawConfig } = experimental_readRawConfig({ config: configPath }, { useRedirectIfAvailable: false });
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || rawConfig.account_id;
if (!accountId) fail("No account id (set CLOUDFLARE_ACCOUNT_ID or account_id in the config).");

function fail(msg) {
  console.error(`::error::ensure-resources: ${msg}`);
  process.exit(1);
}

async function cf(method, path, body) {
  const res = await fetch(`${apiBase}/accounts/${accountId}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok || !json?.success) {
    const errors = (json?.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ");
    const hint = res.status === 403 ? " (the API token lacks permission for this resource type)" : "";
    fail(`${method} ${path} -> HTTP ${res.status}${hint} ${errors}`);
  }
  return json;
}

async function listAll(path, extra = "") {
  const items = [];
  for (let page = 1; ; page++) {
    const json = await cf("GET", `${path}?per_page=100&page=${page}${extra}`);
    items.push(...json.result);
    const info = json.result_info;
    if (!info || json.result.length === 0) break;
    if (info.total_pages !== undefined ? page >= info.total_pages : json.result.length < 100) break;
  }
  return items;
}

async function ensureD1(name) {
  const found = (await listAll("/d1/database", `&name=${encodeURIComponent(name)}`)).find((db) => db.name === name);
  if (found) return { id: found.uuid, created: false };
  const created = await cf("POST", "/d1/database", { name });
  return { id: created.result.uuid, created: true };
}

async function ensureKV(title) {
  const found = (await listAll("/storage/kv/namespaces")).find((ns) => ns.title === title);
  if (found) return { id: found.id, created: false };
  const created = await cf("POST", "/storage/kv/namespaces", { title });
  return { id: created.result.id, created: true };
}

const patch = {};
const report = [];

const d1 = rawConfig.d1_databases ?? [];
for (const [i, b] of d1.entries()) {
  if (b.binding !== "DB") continue;
  const name = b.database_name;
  if (!name) fail(`d1 binding ${b.binding} has no database_name.`);
  const { id, created } = await ensureD1(name);
  report.push(`D1 ${b.binding} -> ${name} (${id})${created ? " [created]" : ""}`);
  if (b.database_id !== id) (patch.d1_databases ??= [])[i] = { database_id: id };
}

const kv = rawConfig.kv_namespaces ?? [];
for (const [i, b] of kv.entries()) {
  const title = KV_TITLES[b.binding];
  if (!title) continue;
  const { id, created } = await ensureKV(title);
  report.push(`KV ${b.binding} -> ${title} (${id})${created ? " [created]" : ""}`);
  if (b.id !== id) (patch.kv_namespaces ??= [])[i] = { id };
}

for (const binding of Object.keys(KV_TITLES)) {
  if (!kv.some((b) => b.binding === binding)) report.push(`KV ${binding}: not in config, skipped`);
}

if (Object.keys(patch).length > 0) {
  // Sparse arrays: getJSONPath (isArrayInsertion=false) only visits the set indexes.
  experimental_patchConfig(configPath, patch, false);
  report.push(`wrote resource ids into ${configPath} (CI workspace only, not committed)`);
} else {
  report.push("config already has the right ids");
}

for (const line of report) console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Resources\n\n${report.map((l) => `- ${l}`).join("\n")}\n\n`);
}
