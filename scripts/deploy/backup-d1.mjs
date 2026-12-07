#!/usr/bin/env node
// Backs up the remote D1 database into <out-dir>:
//   d1-export.sql         `wrangler d1 export --remote` (importable into D1), if D1 accepts it
//   d1-export-sqlite3.sql `--compatibility sqlite3_cli_only` (sqlite3 .dump format, includes
//                          virtual tables; NOT importable into D1), tried only if the first fails
//   tables.json           schema (sqlite_master) + every row of every real table, read with the
//                          D1 query API. Always written; the backup fails only if this fails.
// FTS5 tables (and their shadow tables) are left out of tables.json: memory_fts is a derived
// search index that the application can rebuild from the real tables.
//
//   CLOUDFLARE_API_TOKEN=... node scripts/deploy/backup-d1.mjs <out-dir> [database-name]
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (required); CF_API_BASE (tests only).

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const outDir = process.argv[2];
const dbName = process.argv[3] ?? "claude-memory";
const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
if (!outDir || !token || !account) {
  console.error("usage: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... backup-d1.mjs <out-dir> [db-name]");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const summary = [];

function wranglerExport(file, extra) {
  const r = spawnSync("npx", ["wrangler", "d1", "export", dbName, "--remote", "-y", "--output", join(outDir, file), ...extra], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  const tail = `${r.stdout}\n${r.stderr}`.trim().split("\n").slice(-6).join("\n");
  console.log(`--- wrangler d1 export ${extra.join(" ")} (exit ${r.status})\n${tail}`);
  if (r.status !== 0) rmSync(join(outDir, file), { force: true });
  return r.status === 0;
}

const api = `${process.env.CF_API_BASE ?? "https://api.cloudflare.com/client/v4"}/accounts/${account}/d1/database`;
async function cf(path, init = {}) {
  const res = await fetch(`${api}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) {
    throw new Error(`${path}: HTTP ${res.status} ${(json?.errors ?? []).map((e) => e.message).join("; ")}`);
  }
  return json.result;
}

async function query(uuid, sql, params = []) {
  const result = await cf(`/${uuid}/query`, { method: "POST", body: JSON.stringify({ sql, params }) });
  return result[0].results;
}

async function dumpTables() {
  const db = (await cf(`?name=${encodeURIComponent(dbName)}&per_page=100`)).find((d) => d.name === dbName);
  if (!db) throw new Error(`D1 database ${dbName} not found`);
  const schema = await query(db.uuid, "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name");
  const virtual = schema.filter((s) => s.type === "table" && /^CREATE VIRTUAL TABLE/i.test(s.sql ?? "")).map((s) => s.name);
  const skip = (name) =>
    name.startsWith("sqlite_") || name.startsWith("_cf_") || virtual.some((v) => name === v || name.startsWith(`${v}_`));
  const tables = {};
  for (const t of schema.filter((s) => s.type === "table" && !skip(s.name))) {
    const order = /WITHOUT\s+ROWID/i.test(t.sql ?? "") ? "" : " ORDER BY rowid";
    const rows = [];
    for (let offset = 0; ; offset += 500) {
      const page = await query(db.uuid, `SELECT * FROM "${t.name.replaceAll('"', '""')}"${order} LIMIT 500 OFFSET ?`, [offset]);
      rows.push(...page);
      if (page.length < 500) break;
    }
    tables[t.name] = rows;
  }
  const out = { database: dbName, uuid: db.uuid, exported_at: new Date().toISOString(), skipped_virtual: virtual, schema, tables };
  writeFileSync(join(outDir, "tables.json"), JSON.stringify(out, null, 1));
  return Object.entries(tables).map(([k, v]) => `${k}=${v.length}`).join(", ");
}

if (wranglerExport("d1-export.sql", [])) summary.push("d1-export.sql: OK");
else {
  summary.push("d1-export.sql: failed (see log above; D1 export is documented to reject databases with virtual tables such as FTS5)");
  summary.push(
    wranglerExport("d1-export-sqlite3.sql", ["--compatibility", "sqlite3_cli_only"])
      ? "d1-export-sqlite3.sql: OK (sqlite3 format, not importable into D1)"
      : "d1-export-sqlite3.sql: failed",
  );
}

let ok = true;
try {
  summary.push(`tables.json: OK (${await dumpTables()})`);
} catch (e) {
  ok = false;
  summary.push(`tables.json: FAILED ${e.message}`);
}

console.log(summary.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### D1 backup\n\n${summary.map((l) => `- ${l}`).join("\n")}\n`);
}
if (!ok) process.exit(1);
