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
 *   GET  /api/fs/versions?path=                → { path, current, versions: [{ version, writtenAt, … }] }
 *   GET  /api/fs/version?path=&v=              → raw text of that version
 *   POST /api/fs/restore                       { path, version } → like write
 *   GET  /api/export.zip                       whole tree, native layout
 *   POST /api/import?overwrite=true            body: the zip (application/zip) → { results, counts }
 *
 * Errors: { error: code, message, errors?: [{ field, message }] } with 400/401/403/404/409/422.
 * CSRF: every non-GET request must carry `X-Requested-With: memory-editor` (a custom
 * header cannot be sent cross-site without a CORS preflight, which we never answer) and,
 * when the browser sends Origin, it must be our own origin.
 */
import type { Env } from "../env";
import { FS_ERROR_STATUS, FsError, MemoryFs, type ImportReport } from "../store/fs";
import { currentSession, publicOrigin } from "./http";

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

export async function handleApi(request: Request, env: Env, path: string, method: string): Promise<Response> {
  const s = await currentSession(request, env);
  if (!s) return fail(401, "unauthorized", "登入已過期, 請重新整理頁面後登入。");
  const mutating = method !== "GET" && method !== "HEAD";
  if (mutating && (request.headers.get(API_CSRF_HEADER) !== API_CSRF_VALUE || !sameOrigin(request, env))) {
    return fail(403, "csrf", "請求來源不正確 (缺少 X-Requested-With 標頭或來源不符)。");
  }
  const fs = new MemoryFs(env.DB, s.user.id);
  const q = new URL(request.url).searchParams;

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
