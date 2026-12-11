/**
 * JSON file API for the online editor (doc/PLAN.md 5), authenticated with the web
 * session cookie. All data is scoped to the signed-in user.
 *
 *   GET  /api/fs/stat?path=                    → { type, ctime, mtime, size, readonly, version? }
 *   GET  /api/fs/list?path=                    → { entries: [[name, "file"|"directory"], …] }
 *   GET  /api/fs/read?path=                    → raw file text (X-Version, X-Readonly headers)
 *   PUT  /api/fs/write?path=&create=1&overwrite=1   { content } → { status, path, version, mtime, possibleDuplicates }
 *   POST /api/fs/mkdir                         { path }                   (projects/<scope> only)
 *   POST /api/fs/delete                        { path, recursive? }       (soft delete)
 *   POST /api/fs/rename                        { from, to, overwrite? }   → { moved, relinked }
 *   GET  /api/fs/info?path=                    → { path, scope, name, type, description, modified, createdAt, updatedAt, version, related: [{ name, path|null }] }
 *   GET  /api/fs/versions?path=                → { path, current, versions: [{ version, writtenAt, … }] }
 *   GET  /api/fs/version?path=&v=              → raw text of that version
 *   POST /api/fs/restore                       { path, version } → like write
 *   GET  /api/export.zip                       whole tree, native layout
 *   POST /api/import?overwrite=true            body: the zip (application/zip) → { results, counts }
 *   GET  /api/me                               → { displayName, email, role, providers, createdAt, counts: { global, projects: { scope: n } },
 *                                                  usage: { memories, bytes, quota: { maxMemories, maxBytes } } }
 *   GET  /api/preferences                      → { mode, overrides: [{ scope, mode }], scopes, updatedAt }
 *   PUT  /api/preferences                      { mode? } | { scope, scopeMode } | { scope, remove: true } → like GET
 *   POST /api/logout                           ends the web session (clears the cookie) → { ok, location }
 *
 * Errors: { error: code, message, errors?: [{ field, message }] } with 400/401/403/404/409/413/422
 * (413 "quota": the account's quota, src/store/quota.ts, would be exceeded).
 * CSRF: every non-GET request must carry `X-Requested-With: memory-editor` (a custom
 * header cannot be sent cross-site without a CORS preflight, which we never answer) and,
 * when the browser sends Origin, it must be our own origin.
 */
import type { Env } from "../env";
import { listIdentities } from "../store/accounts";
import { FS_ERROR_STATUS, FsError, MemoryFs, type ImportReport } from "../store/fs";
import { MemoryStore, StoreError, resolveScope } from "../store/memories";
import { getUsage, quotaFromEnv } from "../store/quota";
import { MEMORY_MODES, getPreferences, setPreferences, type MemoryMode, type Preferences } from "../store/preferences";
import { GLOBAL_SCOPE } from "../memory/types";
import { currentSession, endSession, publicOrigin, type CurrentSession } from "./http";

export const API_CSRF_HEADER = "X-Requested-With";
export const API_CSRF_VALUE = "memory-editor";
const MAX_WRITE_BYTES = 256 * 1024;
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

function apiHeaders(extra: Record<string, string> = {}): Headers {
  const h = new Headers(extra);
  h.set("Cache-Control", "no-store");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  h.set("Referrer-Policy", "no-referrer");
  return h;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: apiHeaders({ "Content-Type": "application/json; charset=utf-8" }) });
}

function fail(status: number, error: string, message: string, errors?: unknown[]): Response {
  return json({ error, message, ...(errors && errors.length ? { errors } : {}) }, status);
}

export function sameOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return origin === new URL(request.url).origin || origin === publicOrigin(env);
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (!ct.startsWith("application/json")) return null;
  const len = Number(request.headers.get("Content-Length") ?? "0");
  if (len > MAX_WRITE_BYTES * 2) return null;
  try {
    const text = await request.text();
    if (text.length > MAX_WRITE_BYTES * 2) return null;
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const flag = (v: string | null) => v === "1" || v === "true";

export async function readLimited(request: Request, max: number): Promise<Uint8Array | null> {
  const len = Number(request.headers.get("Content-Length") ?? "0");
  if (len > max) return null;
  const buf = new Uint8Array(await request.arrayBuffer());
  return buf.length > max ? null : buf;
}

export function importSummary(r: ImportReport): string {
  const label: Record<string, string> = { created: "新增", updated: "更新", unchanged: "未變更", skipped: "略過", conflict: "衝突", invalid: "無效" };
  return Object.keys(label)
    .filter((k) => r.counts[k])
    .map((k) => `${label[k]} ${r.counts[k]}`)
    .join("、");
}

const isMode = (v: unknown): v is MemoryMode => typeof v === "string" && (MEMORY_MODES as readonly string[]).includes(v);

async function preferencesBody(env: Env, userId: string, prefs?: Preferences): Promise<Record<string, unknown>> {
  const p = prefs ?? (await getPreferences(env.DB, userId));
  const scopes = (await new MemoryStore(env.DB, userId).listScopes()).map((x) => x.scope).filter((x) => x !== GLOBAL_SCOPE);
  const overrides = Object.entries(p.scopeOverrides)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([scope, mode]) => ({ scope, mode }));
  return { mode: p.mode, overrides, scopes: [...new Set([...scopes, ...overrides.map((o) => o.scope)])].sort(), updatedAt: p.updatedAt };
}

/** PUT /api/preferences: the same rules as the MCP tool set_preferences and /settings. */
async function putPreferences(request: Request, env: Env, s: CurrentSession): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail(400, "bad_request", "請求格式不正確 (需要 JSON)。");
  const hasScope = body.scope !== undefined;
  if (body.mode === undefined && !hasScope) return fail(400, "bad_request", "需要 mode, 或 scope 加上 scopeMode / remove。");
  if (body.mode !== undefined && !isMode(body.mode)) return fail(422, "invalid", `模式不正確: 必須是 ${MEMORY_MODES.join(" / ")}。`);
  const update: { mode?: MemoryMode; scopeOverrides?: Record<string, MemoryMode | null> } = {};
  if (isMode(body.mode)) update.mode = body.mode;
  if (hasScope) {
    let scope: string;
    try {
      scope = resolveScope(str(body.scope));
    } catch (e) {
      if (e instanceof StoreError) return fail(422, "invalid", "專案名稱 (scope) 不正確: 請用 git remote 的 repo 名稱, 例如 claude-memory-mcp。");
      throw e;
    }
    if (scope === GLOBAL_SCOPE) return fail(422, "invalid", "global 不是專案; 請改用預設模式 (mode)。");
    const remove = body.remove === true || body.scopeMode === "inherit";
    if (!remove && !isMode(body.scopeMode)) return fail(422, "invalid", `專案模式不正確: scopeMode 必須是 ${MEMORY_MODES.join(" / ")}, 或用 remove: true 移除覆寫。`);
    update.scopeOverrides = { [scope]: remove ? null : (body.scopeMode as MemoryMode) };
  }
  return json(await preferencesBody(env, s.user.id, await setPreferences(env.DB, s.user.id, update)));
}

/** GET /api/me: basic account info. Never session ids or provider tokens. */
async function getMe(env: Env, s: CurrentSession): Promise<Response> {
  const ids = await listIdentities(env.DB, s.user.id);
  const scopes = await new MemoryStore(env.DB, s.user.id).listScopes();
  const usage = await getUsage(env.DB, s.user.id);
  const projects: Record<string, number> = {};
  let global = 0;
  for (const x of scopes) {
    if (x.scope === GLOBAL_SCOPE) global = x.count;
    else projects[x.scope] = x.count;
  }
  return json({
    displayName: s.user.display_name ?? s.user.email ?? "",
    email: s.user.email,
    role: s.user.role,
    providers: [...new Set(ids.map((i) => i.provider))],
    createdAt: s.user.created_at,
    counts: { global, projects, total: scopes.reduce((a, x) => a + x.count, 0) },
    usage: { ...usage, quota: quotaFromEnv(env) },
  });
}

export async function handleApi(request: Request, env: Env, path: string, method: string): Promise<Response> {
  const s = await currentSession(request, env);
  if (!s) return fail(401, "unauthorized", "登入已過期, 請重新整理頁面後登入。");
  const mutating = method !== "GET" && method !== "HEAD";
  if (mutating && (request.headers.get(API_CSRF_HEADER) !== API_CSRF_VALUE || !sameOrigin(request, env))) {
    return fail(403, "csrf", "請求來源不正確 (缺少 X-Requested-With 標頭或來源不符)。");
  }
  const fs = new MemoryFs(env.DB, s.user.id, undefined, quotaFromEnv(env));
  const q = new URL(request.url).searchParams;

  if (path === "/api/me") return method === "GET" ? getMe(env, s) : fail(405, "method_not_allowed", "Method Not Allowed");
  if (path === "/api/preferences") {
    if (method === "GET") return json(await preferencesBody(env, s.user.id));
    if (method === "PUT") return putPreferences(request, env, s);
    return fail(405, "method_not_allowed", "Method Not Allowed");
  }
  if (path === "/api/logout") {
    if (method !== "POST") return fail(405, "method_not_allowed", "Method Not Allowed");
    const h = apiHeaders({ "Content-Type": "application/json; charset=utf-8" });
    await endSession(request, env, h);
    return new Response(JSON.stringify({ ok: true, location: "/login" }), { headers: h });
  }

  try {
    if (path === "/api/export.zip" && method === "GET") {
      const zip = await fs.exportZip();
      const day = new Date().toISOString().slice(0, 10);
      return new Response(zip, {
        headers: apiHeaders({ "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="claude-memory-${day}.zip"` }),
      });
    }
    if (path === "/api/import" && method === "POST") {
      const body = await readLimited(request, MAX_IMPORT_BYTES);
      if (!body) return fail(413, "too_large", `zip 檔不能超過 ${MAX_IMPORT_BYTES / 1024 / 1024} MB。`);
      const report = await fs.importZip(body, { overwrite: flag(q.get("overwrite")) });
      return json({ ...report, summary: importSummary(report) });
    }

    const op = path.slice("/api/fs/".length);
    if (!path.startsWith("/api/fs/")) return fail(404, "not_found", "Not Found");

    if (method === "GET") {
      const p = q.get("path") ?? "";
      switch (op) {
        case "stat":
          return json(await fs.stat(p));
        case "list":
          return json({ entries: await fs.readDirectory(p) });
        case "read": {
          const f = await fs.readFile(p);
          return new Response(f.content, {
            headers: apiHeaders({
              "Content-Type": "text/markdown; charset=utf-8",
              "X-Version": String(f.version),
              "X-Mtime": String(f.mtime),
              "X-Readonly": f.readonly ? "1" : "0",
            }),
          });
        }
        case "info":
          return json(await fs.info(p));
        case "versions":
          return json(await fs.listVersions(p));
        case "version": {
          const v = Number(q.get("v"));
          if (!Number.isInteger(v) || v < 1) return fail(400, "invalid", "版本號碼不正確。");
          return new Response(await fs.readVersion(p, v), { headers: apiHeaders({ "Content-Type": "text/markdown; charset=utf-8" }) });
        }
      }
      return fail(404, "not_found", "Not Found");
    }

    if (op === "write" && method === "PUT") {
      const body = await readJson(request);
      if (!body || typeof body.content !== "string") return fail(400, "bad_request", "請求格式不正確 (需要 JSON { content })。");
      if (new TextEncoder().encode(body.content).length > MAX_WRITE_BYTES) return fail(413, "too_large", "檔案太大 (上限 256 KB)。");
      const out = await fs.writeFile(q.get("path") ?? "", body.content, { create: flag(q.get("create")), overwrite: flag(q.get("overwrite")) });
      return json(out);
    }
    if (method === "POST" && ["mkdir", "delete", "rename", "restore"].includes(op)) {
      const body = await readJson(request);
      if (!body) return fail(400, "bad_request", "請求格式不正確 (需要 JSON)。");
      switch (op) {
        case "mkdir":
          await fs.createDirectory(str(body.path));
          return json({ ok: true }, 201);
        case "delete":
          return json(await fs.delete(str(body.path), { recursive: body.recursive === true }));
        case "rename":
          return json(await fs.rename(str(body.from), str(body.to), { overwrite: body.overwrite === true }));
        case "restore": {
          const v = Number(body.version);
          if (!Number.isInteger(v) || v < 1) return fail(400, "invalid", "版本號碼不正確。");
          return json(await fs.restoreVersion(str(body.path), v));
        }
      }
    }
    return fail(405, "method_not_allowed", "Method Not Allowed");
  } catch (e) {
    if (e instanceof FsError) return fail(FS_ERROR_STATUS[e.code], e.code, e.message, e.errors);
    throw e;
  }
}
