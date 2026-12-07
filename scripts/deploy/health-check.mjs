#!/usr/bin/env node
// Post-deploy check of the live Worker, on the custom domain and on workers.dev:
//   GET /health -> 200 {"ok":true}
//   POST /mcp without a token -> 401
// The custom domain may need a few minutes for its first certificate, so it is polled.
//
//   node scripts/deploy/health-check.mjs
//
// Env: CUSTOM_DOMAIN_URL (default https://memory.cojad.com),
//      WORKERS_DEV_URL (optional; else looked up via the API with CLOUDFLARE_API_TOKEN),
//      WORKER_NAME (default claude-memory-mcp), CLOUDFLARE_ACCOUNT_ID,
//      HEALTH_TIMEOUT_SECONDS (default 900).

import { appendFileSync } from "node:fs";

const customUrl = (process.env.CUSTOM_DOMAIN_URL || "https://memory.cojad.com").replace(/\/$/, "");
const timeoutMs = Number(process.env.HEALTH_TIMEOUT_SECONDS || 900) * 1000;
const workerName = process.env.WORKER_NAME || "claude-memory-mcp";

async function workersDevUrl() {
  if (process.env.WORKERS_DEV_URL) return process.env.WORKERS_DEV_URL.replace(/\/$/, "");
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
  if (!token || !account) return null;
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/subdomain`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = await res.json();
    return json?.result?.subdomain ? `https://${workerName}.${json.result.subdomain}.workers.dev` : null;
  } catch {
    return null;
  }
}

async function probe(base) {
  const out = { health: "-", mcp: "-", ok: false };
  try {
    const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) });
    const body = await r.text();
    let ok = false;
    try {
      ok = r.status === 200 && JSON.parse(body)?.ok === true;
    } catch {}
    out.health = ok ? "200 ok" : `${r.status} ${body.slice(0, 80)}`;
    if (!ok) return out;
    const m = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      signal: AbortSignal.timeout(10_000),
    });
    out.mcp = String(m.status);
    out.ok = m.status === 401;
  } catch (e) {
    out.health = `error: ${e.cause?.code ?? e.message}`;
  }
  return out;
}

const targets = [{ name: "custom domain", base: customUrl }];
const dev = await workersDevUrl();
if (dev) targets.push({ name: "workers.dev", base: dev });
else console.log("workers.dev URL unknown (no WORKERS_DEV_URL and subdomain lookup failed); checking custom domain only");

const results = new Map();
const deadline = Date.now() + timeoutMs;
for (let attempt = 1; ; attempt++) {
  for (const t of targets) {
    if (results.get(t.name)?.ok) continue;
    const r = await probe(t.base);
    results.set(t.name, r);
    console.log(`[${attempt}] ${t.name} ${t.base}: /health ${r.health}, /mcp (no token) ${r.mcp}${r.ok ? " -> OK" : ""}`);
  }
  if (targets.every((t) => results.get(t.name).ok) || Date.now() > deadline) break;
  await new Promise((r) => setTimeout(r, 15_000));
}

const lines = targets.map((t) => {
  const r = results.get(t.name);
  return `| ${t.name} | ${t.base} | ${r.health} | ${r.mcp} | ${r.ok ? "OK" : "FAIL"} |`;
});
const table = ["| target | url | /health | /mcp no token (want 401) | result |", "|---|---|---|---|---|", ...lines].join("\n");
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Health check\n\n${table}\n\n`);

const failed = targets.filter((t) => !results.get(t.name).ok);
if (failed.length) {
  console.error(`::error::health check failed for: ${failed.map((t) => `${t.name} (${t.base})`).join(", ")}`);
  process.exit(1);
}
