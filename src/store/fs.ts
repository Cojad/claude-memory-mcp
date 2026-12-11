// Virtual file system over the memory files of one user (doc/PLAN.md 3, 5).
// Used by the online editor (/api/fs/*) and zip export / import.
//
//   /                      root: global/, projects/
//   global/                MEMORY.md (generated, read-only) + <name>.md
//   projects/              one folder per scope
//   projects/<scope>/      MEMORY.md (generated, read-only) + <name>.md
//
// Every write goes through MemoryStore (validation incl. secret detection, version
// history, memory_index + FTS, MEMORY.md regeneration), exactly like MCP `remember`.

import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { parseMemoryFile } from "../memory/format";
import { INDEX_FILENAME, isValidScope, parsePath, scopeDir } from "../memory/paths";
import { GLOBAL_SCOPE, type Memory, type ValidationError } from "../memory/types";
import { MemoryStore, StoreError, type DuplicateCandidate } from "./memories";
import { DEFAULT_QUOTA, type Quota } from "./quota";

export type FsErrorCode = "quota" | "not_found" | "exists" | "readonly" | "invalid_path" | "invalid" | "not_empty" | "is_directory" | "not_directory";

export const FS_ERROR_STATUS: Record<FsErrorCode, number> = {
  quota: 413,
  not_found: 404,
  exists: 409,
  readonly: 403,
  invalid_path: 400,
  invalid: 422,
  not_empty: 409,
  is_directory: 400,
  not_directory: 400,
};

export class FsError extends Error {
  constructor(
    readonly code: FsErrorCode,
    message: string,
    readonly errors: ValidationError[] = [],
  ) {
    super(message);
  }
}

export type FileType = "file" | "directory";

export interface FsStat {
  type: FileType;
  /** epoch ms */
  ctime: number;
  mtime: number;
  size: number;
  readonly: boolean;
  version?: number;
}

type Node =
  | { kind: "root" }
  | { kind: "projects" }
  | { kind: "dir"; scope: string; path: string }
  | { kind: "index"; scope: string; path: string }
  | { kind: "memory"; scope: string; name: string; path: string };

const PATH_HELP = "路徑必須是 global/<name>.md 或 projects/<scope>/<name>.md (name 為 kebab-case)";
const INDEX_READONLY = "MEMORY.md 由伺服器依各記憶檔自動產生, 不能直接編輯、刪除或改名";

/** Normalize "/a//b/" → "a/b". */
export function normalizeFsPath(raw: string): string {
  return raw
    .split("/")
    .filter((p) => p !== "" && p !== ".")
    .join("/");
}

function classify(raw: string): Node | null {
  const path = normalizeFsPath(raw);
  if (path.split("/").some((p) => p === "..")) return null;
  if (path === "") return { kind: "root" };
  if (path === "projects") return { kind: "projects" };
  if (path === GLOBAL_SCOPE) return { kind: "dir", scope: GLOBAL_SCOPE, path };
  const parts = path.split("/");
  if (parts.length === 2 && parts[0] === "projects") {
    const scope = parts[1] ?? "";
    if (scope === GLOBAL_SCOPE || !isValidScope(scope)) return null;
    return { kind: "dir", scope, path };
  }
  const p = parsePath(path);
  if (!p) return null;
  if (p.isIndex) return { kind: "index", scope: p.scope, path };
  return { kind: "memory", scope: p.scope, name: p.name!, path };
}

/** Reads of paths outside the memory tree (e.g. .vscode/settings.json) are plain "not found". */
function requireNode(path: string, read = false): Node {
  const n = classify(path);
  if (!n) {
    if (read) throw new FsError("not_found", `找不到 ${normalizeFsPath(path)}`);
    throw new FsError("invalid_path", `${PATH_HELP}: ${JSON.stringify(path)}`);
  }
  return n;
}

const enc = new TextEncoder();
const byteLength = (s: string) => enc.encode(s).length;
const ms = (iso: string) => Date.parse(iso) || 0;

interface LiveFile {
  path: string;
  content: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface WriteOutcome {
  status: "created" | "updated" | "unchanged";
  path: string;
  version: number;
  mtime: number;
  possibleDuplicates: DuplicateCandidate[];
  /** The stored (canonical) file content. */
  content: string;
}

export interface MemoryInfo {
  path: string;
  scope: string;
  name: string;
  type: string;
  description: string;
  /** frontmatter `modified` */
  modified: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  related: { name: string; path: string | null }[];
}

export interface ImportReport {
  results: { path: string; status: "created" | "updated" | "unchanged" | "skipped" | "conflict" | "invalid"; message?: string; errors?: ValidationError[] }[];
  counts: Record<string, number>;
}

/** Zip import limits (zip-bomb protection). */
export const IMPORT_LIMITS = { maxEntries: 2000, maxFileBytes: 512 * 1024, maxTotalBytes: 20 * 1024 * 1024 };

/** Replace [[old]] links and related entries `old` → `next` in a memory. */
function relink(m: Memory, old: string, next: string): Memory | null {
  const re = new RegExp(`\\[\\[${old.replace(/[-.]/g, "\\$&")}\\]\\]`, "g");
  const sub = (s: string | undefined) => (s === undefined ? s : s.replace(re, `[[${next}]]`));
  const related = m.related.map((r) => (r === old ? next : r));
  const out: Memory = { ...m, body: sub(m.body)!, related: [...new Set(related)] };
  if (m.why !== undefined) out.why = sub(m.why);
  if (m.howToApply !== undefined) out.howToApply = sub(m.howToApply);
  const changed = out.body !== m.body || out.why !== m.why || out.howToApply !== m.howToApply || related.some((r, i) => r !== m.related[i]);
  return changed ? out : null;
}

export class MemoryFs {
  readonly store: MemoryStore;

  constructor(
    readonly db: D1Database,
    readonly userId: string,
    now: () => Date = () => new Date(),
    quota: Quota = DEFAULT_QUOTA,
  ) {
    this.store = new MemoryStore(db, userId, now, quota);
  }

  // ------------------------------------------------------------------ helpers

  private async liveFiles(prefix: string): Promise<LiveFile[]> {
    const { results } = await this.db
      .prepare(
        `SELECT path, content, version, created_at, updated_at FROM files
         WHERE user_id = ? AND deleted_at IS NULL AND substr(path, 1, ?) = ? ORDER BY path`,
      )
      .bind(this.userId, prefix.length, prefix)
      .all<LiveFile>();
    return results;
  }

  private async liveFile(path: string): Promise<LiveFile | null> {
    return this.db
      .prepare(`SELECT path, content, version, created_at, updated_at FROM files WHERE user_id = ? AND path = ? AND deleted_at IS NULL`)
      .bind(this.userId, path)
      .first<LiveFile>();
  }

  private async dirRow(path: string): Promise<{ created_at: string } | null> {
    return this.db.prepare(`SELECT created_at FROM directories WHERE user_id = ? AND path = ?`).bind(this.userId, path).first();
  }

  /** Stat of a scope folder, or null if it does not exist. */
  private async dirStat(scope: string, path: string): Promise<FsStat | null> {
    const agg = await this.db
      .prepare(
        `SELECT MIN(created_at) AS c, MAX(updated_at) AS u, COUNT(*) AS n FROM files
         WHERE user_id = ? AND deleted_at IS NULL AND substr(path, 1, ?) = ?`,
      )
      .bind(this.userId, path.length + 1, `${path}/`)
      .first<{ c: string | null; u: string | null; n: number }>();
    const row = await this.dirRow(path);
    if (scope !== GLOBAL_SCOPE && !row && !agg?.n) return null;
    const c = agg?.c ?? row?.created_at ?? null;
    const u = agg?.u ?? row?.created_at ?? null;
    return { type: "directory", ctime: c ? ms(c) : 0, mtime: u ? ms(u) : 0, size: 0, readonly: false };
  }

  private parseStored(f: { path: string; content: string }, name: string): Memory {
    const parsed = parseMemoryFile(f.content, `${name}.md`);
    if (!parsed.ok) throw new FsError("invalid", `儲存的檔案 ${f.path} 格式不正確`, parsed.errors);
    return parsed.memory;
  }

  private async rememberOrThrow(scope: string, memory: Memory): Promise<WriteOutcome> {
    const res = await this.store.remember(scope, memory, "web");
    if (!res.ok) {
      const quota = res.errors.find((e) => e.field === "quota");
      if (quota) throw new FsError("quota", quota.message);
      throw new FsError("invalid", "驗證失敗, 沒有存檔", res.errors);
    }
    const f = await this.liveFile(res.path);
    return {
      status: res.status,
      path: res.path,
      version: res.version,
      mtime: f ? ms(f.updated_at) : 0,
      possibleDuplicates: res.possibleDuplicates,
      content: f?.content ?? "",
    };
  }

  // ------------------------------------------------------------------ read

  async stat(path: string): Promise<FsStat> {
    const n = requireNode(path, true);
    if (n.kind === "root" || n.kind === "projects") return { type: "directory", ctime: 0, mtime: 0, size: 0, readonly: false };
    if (n.kind === "dir") {
      const s = await this.dirStat(n.scope, n.path);
      if (!s) throw new FsError("not_found", `找不到資料夾 ${n.path}`);
      return s;
    }
    const f = await this.liveFile(n.path);
    if (!f) throw new FsError("not_found", `找不到檔案 ${n.path}`);
    return { type: "file", ctime: ms(f.created_at), mtime: ms(f.updated_at), size: byteLength(f.content), readonly: n.kind === "index", version: f.version };
  }

  async readDirectory(path: string): Promise<[string, FileType][]> {
    const n = requireNode(path, true);
    if (n.kind === "root") return [[GLOBAL_SCOPE, "directory"], ["projects", "directory"]];
    if (n.kind === "projects") {
      const { results } = await this.db
        .prepare(
          `SELECT DISTINCT path FROM files WHERE user_id = ? AND deleted_at IS NULL AND substr(path, 1, 9) = 'projects/'
           UNION SELECT path FROM directories WHERE user_id = ?`,
        )
        .bind(this.userId, this.userId)
        .all<{ path: string }>();
      const scopes = new Set<string>();
      for (const r of results) {
        const s = r.path.split("/")[1];
        if (s && isValidScope(s) && s !== GLOBAL_SCOPE) scopes.add(s);
      }
      return [...scopes].sort().map((s) => [s, "directory"]);
    }
    if (n.kind === "dir") {
      if (!(await this.dirStat(n.scope, n.path))) throw new FsError("not_found", `找不到資料夾 ${n.path}`);
      const files = await this.liveFiles(`${n.path}/`);
      return files
        .map((f) => f.path.slice(n.path.length + 1))
        .filter((name) => !name.includes("/"))
        .sort((a, b) => (a === INDEX_FILENAME ? -1 : b === INDEX_FILENAME ? 1 : a.localeCompare(b)))
        .map((name) => [name, "file"]);
    }
    throw new FsError("not_directory", `${n.path} 不是資料夾`);
  }

  async readFile(path: string): Promise<{ content: string; version: number; mtime: number; readonly: boolean }> {
    const n = requireNode(path, true);
    if (n.kind !== "memory" && n.kind !== "index") throw new FsError("is_directory", `${normalizeFsPath(path) || "/"} 是資料夾`);
    const f = await this.liveFile(n.path);
    if (!f) throw new FsError("not_found", `找不到檔案 ${n.path}`);
    return { content: f.content, version: f.version, mtime: ms(f.updated_at), readonly: n.kind === "index" };
  }

  /**
   * Parsed metadata of a memory file for the editor's "current file" view. Related
   * memories are resolved like [[links]]: same scope first, then global (path null when
   * neither exists).
   */
  async info(path: string): Promise<MemoryInfo> {
    const n = requireNode(path, true);
    if (n.kind === "index") throw new FsError("readonly", INDEX_READONLY);
    if (n.kind !== "memory") throw new FsError("is_directory", `${normalizeFsPath(path) || "/"} 是資料夾`);
    const f = await this.liveFile(n.path);
    if (!f) throw new FsError("not_found", `找不到檔案 ${n.path}`);
    const m = this.parseStored(f, n.name);
    const related: MemoryInfo["related"] = [];
    for (const r of m.related) {
      let found: string | null = null;
      for (const scope of n.scope === GLOBAL_SCOPE ? [GLOBAL_SCOPE] : [n.scope, GLOBAL_SCOPE]) {
        const p = `${scopeDir(scope)}/${r}.md`;
        if (await this.liveFile(p)) {
          found = p;
          break;
        }
      }
      related.push({ name: r, path: found });
    }
    return {
      path: n.path,
      scope: n.scope,
      name: m.name,
      type: m.type,
      description: m.description,
      modified: m.modified ?? null,
      createdAt: f.created_at,
      updatedAt: f.updated_at,
      version: f.version,
      related,
    };
  }

  // ------------------------------------------------------------------ write

  async writeFile(path: string, content: string, opts: { create: boolean; overwrite: boolean }): Promise<WriteOutcome> {
    const n = requireNode(path);
    if (n.kind === "index") throw new FsError("readonly", INDEX_READONLY);
    if (n.kind !== "memory") throw new FsError("is_directory", `${n.kind === "dir" ? n.path : "/"} 是資料夾`);
    const existing = await this.liveFile(n.path);
    if (!existing && !opts.create) throw new FsError("not_found", `找不到檔案 ${n.path}`);
    if (existing && !opts.overwrite) throw new FsError("exists", `檔案已存在: ${n.path}`);
    const parsed = parseMemoryFile(content, `${n.name}.md`);
    if (!parsed.ok) throw new FsError("invalid", "驗證失敗, 沒有存檔", parsed.errors);
    const out = await this.rememberOrThrow(n.scope, parsed.memory);
    await this.db.prepare(`DELETE FROM directories WHERE user_id = ? AND path = ?`).bind(this.userId, scopeDir(n.scope)).run();
    return out;
  }

  async createDirectory(path: string): Promise<void> {
    const n = requireNode(path);
    if (n.kind !== "dir" || n.scope === GLOBAL_SCOPE) {
      if (n.kind === "root" || n.kind === "projects" || n.kind === "dir") throw new FsError("exists", `資料夾已存在: ${normalizeFsPath(path) || "/"}`);
      throw new FsError("invalid_path", "只能在 projects/ 下建立資料夾 (一個資料夾 = 一個專案 scope, 名稱用 git repo 名稱)");
    }
    if (await this.dirStat(n.scope, n.path)) throw new FsError("exists", `資料夾已存在: ${n.path}`);
    await this.db
      .prepare(`INSERT OR IGNORE INTO directories (user_id, path, created_at) VALUES (?, ?, ?)`)
      .bind(this.userId, n.path, new Date().toISOString())
      .run();
  }

  /** Soft delete (memories stay in version history). */
  async delete(path: string, opts: { recursive: boolean }): Promise<{ deleted: string[] }> {
    const n = requireNode(path);
    if (n.kind === "index") throw new FsError("readonly", INDEX_READONLY);
    if (n.kind === "root" || n.kind === "projects" || (n.kind === "dir" && n.scope === GLOBAL_SCOPE)) {
      throw new FsError("readonly", "global/ 與 projects/ 是固定的資料夾, 不能刪除");
    }
    if (n.kind === "memory") {
      try {
        await this.store.forget(n.scope, n.name, "deleted in the online editor");
      } catch (e) {
        if (e instanceof StoreError && e.code === "not_found") throw new FsError("not_found", `找不到檔案 ${n.path}`);
        throw e;
      }
      return { deleted: [n.path] };
    }
    if (!(await this.dirStat(n.scope, n.path))) throw new FsError("not_found", `找不到資料夾 ${n.path}`);
    const files = (await this.liveFiles(`${n.path}/`)).filter((f) => !f.path.endsWith(`/${INDEX_FILENAME}`));
    if (files.length && !opts.recursive) throw new FsError("not_empty", `資料夾 ${n.path} 不是空的`);
    const deleted: string[] = [];
    for (const f of files) {
      const p = parsePath(f.path);
      if (!p?.name) continue;
      await this.store.forget(n.scope, p.name, `folder ${n.path} deleted in the online editor`);
      deleted.push(f.path);
    }
    await this.db.prepare(`DELETE FROM directories WHERE user_id = ? AND path = ?`).bind(this.userId, n.path).run();
    return { deleted };
  }

  /**
   * Rename / move a memory (new name → frontmatter name updated; [[links]] and related
   * entries pointing to the old name are rewritten), or rename a project folder (scope).
   */
  async rename(fromRaw: string, toRaw: string, opts: { overwrite: boolean }): Promise<{ moved: string[]; relinked: string[] }> {
    const from = requireNode(fromRaw);
    const to = requireNode(toRaw);
    if (from.kind === "index" || to.kind === "index") throw new FsError("readonly", INDEX_READONLY);

    if (from.kind === "memory") {
      if (to.kind !== "memory") throw new FsError("invalid_path", `${PATH_HELP}: ${JSON.stringify(toRaw)}`);
      if (from.path === to.path) return { moved: [], relinked: [] };
      const src = await this.liveFile(from.path);
      if (!src) throw new FsError("not_found", `找不到檔案 ${from.path}`);
      if (!opts.overwrite && (await this.liveFile(to.path))) throw new FsError("exists", `檔案已存在: ${to.path}`);
      const m = this.parseStored(src, from.name);
      await this.rememberOrThrow(to.scope, { ...m, name: to.name });
      await this.store.forget(from.scope, from.name, `renamed to ${to.path}`);
      await this.db.prepare(`DELETE FROM directories WHERE user_id = ? AND path = ?`).bind(this.userId, scopeDir(to.scope)).run();
      const relinked = from.name === to.name ? [] : await this.relinkAll(from.scope, from.name, to.name);
      return { moved: [to.path], relinked };
    }

    if (from.kind === "dir" && from.scope !== GLOBAL_SCOPE) {
      if (to.kind !== "dir" || to.scope === GLOBAL_SCOPE) throw new FsError("invalid_path", "專案資料夾只能改名為 projects/<scope>");
      if (from.path === to.path) return { moved: [], relinked: [] };
      if (!(await this.dirStat(from.scope, from.path))) throw new FsError("not_found", `找不到資料夾 ${from.path}`);
      const target = await this.dirStat(to.scope, to.path);
      if (target && !opts.overwrite) throw new FsError("exists", `資料夾已存在: ${to.path}`);
      const files = (await this.liveFiles(`${from.path}/`)).filter((f) => !f.path.endsWith(`/${INDEX_FILENAME}`));
      const moved: string[] = [];
      for (const f of files) {
        const p = parsePath(f.path);
        if (!p?.name) continue;
        const m = this.parseStored(f, p.name);
        const out = await this.rememberOrThrow(to.scope, m);
        await this.store.forget(from.scope, p.name, `folder renamed to ${to.path}`);
        moved.push(out.path);
      }
      await this.db.prepare(`DELETE FROM directories WHERE user_id = ? AND path = ?`).bind(this.userId, from.path).run();
      if (moved.length === 0) {
        await this.db
          .prepare(`INSERT OR IGNORE INTO directories (user_id, path, created_at) VALUES (?, ?, ?)`)
          .bind(this.userId, to.path, new Date().toISOString())
          .run();
      }
      return { moved, relinked: [] };
    }
    throw new FsError("readonly", "global/ 與 projects/ 是固定的資料夾, 不能改名");
  }

  /** Rewrite links to `old` in memories of `scope` (all scopes when `scope` is global). */
  private async relinkAll(scope: string, old: string, next: string): Promise<string[]> {
    const prefix = scope === GLOBAL_SCOPE ? "" : `${scopeDir(scope)}/`;
    const files = await this.liveFiles(prefix);
    const changed: string[] = [];
    for (const f of files) {
      if (!f.content.includes(old)) continue;
      const p = parsePath(f.path);
      if (!p?.name) continue;
      const parsed = parseMemoryFile(f.content, `${p.name}.md`);
      if (!parsed.ok) continue;
      const m = relink(parsed.memory, old, next);
      if (!m) continue;
      const res = await this.store.remember(p.scope, m, "web");
      if (res.ok) changed.push(f.path);
    }
    return changed;
  }

  // ------------------------------------------------------------------ versions

  async listVersions(path: string): Promise<{
    path: string;
    current: { version: number; updatedAt: string; deleted: boolean } | null;
    versions: { version: number; writtenAt: string; replacedAt: string | null; current: boolean; deleted: boolean }[];
  }> {
    const n = requireNode(path);
    if (n.kind !== "memory" && n.kind !== "index") throw new FsError("is_directory", `${normalizeFsPath(path) || "/"} 是資料夾`);
    if (n.kind === "index") return { path: n.path, current: null, versions: [] };
    const cur = await this.store.getFile(n.path, true);
    const old = await this.store.listFileVersions(n.path);
    if (!cur && old.length === 0) throw new FsError("not_found", `找不到檔案 ${n.path}`);
    type V = { version: number; writtenAt: string; replacedAt: string | null; current: boolean; deleted: boolean };
    const versions: V[] = old.map((v) => ({ version: v.version, writtenAt: v.writtenAt, replacedAt: v.replacedAt, current: false, deleted: false }));
    if (cur) versions.push({ version: cur.version, writtenAt: cur.updated_at, replacedAt: null, current: cur.deleted_at === null, deleted: cur.deleted_at !== null });
    // Same version number can appear twice (file deleted then revived); keep the newest.
    const byVersion = new Map<number, V>();
    for (const v of versions) byVersion.set(v.version, v);
    return {
      path: n.path,
      current: cur ? { version: cur.version, updatedAt: cur.updated_at, deleted: cur.deleted_at !== null } : null,
      versions: [...byVersion.values()].sort((a, b) => b.version - a.version),
    };
  }

  async readVersion(path: string, version: number): Promise<string> {
    const n = requireNode(path);
    if (n.kind !== "memory") throw new FsError("not_found", `沒有 ${normalizeFsPath(path)} 的版本紀錄`);
    const cur = await this.store.getFile(n.path, true);
    if (cur && cur.version === version) return cur.content;
    const old = (await this.store.listFileVersions(n.path)).filter((v) => v.version === version);
    const hit = old[old.length - 1];
    if (!hit) throw new FsError("not_found", `找不到 ${n.path} 的第 ${version} 版`);
    return hit.content;
  }

  /** Write an old version back as the newest version (validated like any write). */
  async restoreVersion(path: string, version: number): Promise<WriteOutcome> {
    const n = requireNode(path);
    if (n.kind !== "memory") throw new FsError("invalid_path", `${PATH_HELP}: ${JSON.stringify(path)}`);
    const content = await this.readVersion(n.path, version);
    const parsed = parseMemoryFile(content, `${n.name}.md`);
    if (!parsed.ok) throw new FsError("invalid", `第 ${version} 版沒有通過目前的驗證規則, 無法還原`, parsed.errors);
    return this.rememberOrThrow(n.scope, parsed.memory);
  }

  // ------------------------------------------------------------------ zip

  /** Whole tree in the native layout (global/…, projects/<scope>/…), MEMORY.md included. */
  async exportZip(): Promise<Uint8Array> {
    const files = await this.liveFiles("");
    const tree: Zippable = {};
    for (const f of files) {
      if (!classify(f.path) || f.path.split("/").length < 2) continue;
      tree[f.path] = [strToU8(f.content), { mtime: new Date(ms(f.updated_at) || Date.now()) }];
    }
    return zipSync(tree, { level: 6 });
  }

  /**
   * Import a zip in the native layout. A single wrapping folder is tolerated. Existing
   * memories with different content are reported as conflicts unless overwrite=true.
   */
  async importZip(bytes: Uint8Array, opts: { overwrite: boolean }): Promise<ImportReport> {
    let entries: Record<string, Uint8Array>;
    let total = 0;
    let count = 0;
    try {
      entries = unzipSync(bytes, {
        filter: (f) => {
          if (f.name.endsWith("/")) return false;
          count++;
          total += f.originalSize;
          if (count > IMPORT_LIMITS.maxEntries) throw new FsError("invalid", `zip 檔案數超過上限 (${IMPORT_LIMITS.maxEntries})`);
          if (f.originalSize > IMPORT_LIMITS.maxFileBytes) throw new FsError("invalid", `zip 內的檔案過大: ${f.name}`);
          if (total > IMPORT_LIMITS.maxTotalBytes) throw new FsError("invalid", "zip 解壓後總大小超過上限");
          return true;
        },
      });
    } catch (e) {
      if (e instanceof FsError) throw e;
      throw new FsError("invalid", "無法讀取 zip 檔");
    }
    const names = Object.keys(entries).filter((n) => !n.split("/").some((p) => p.startsWith(".") || p === "__MACOSX"));
    // Tolerate one wrapping folder (e.g. "memory-export/global/…").
    const isTop = (n: string) => n.startsWith("global/") || n.startsWith("projects/");
    let strip = "";
    if (!names.some(isTop)) {
      const first = names[0]?.split("/")[0];
      if (first && names.every((n) => n.startsWith(`${first}/`) && isTop(n.slice(first.length + 1)))) strip = `${first}/`;
    }
    const results: ImportReport["results"] = [];
    const byScope = new Map<string, { filename: string; content: string; path: string }[]>();
    for (const name of names.sort()) {
      const path = name.slice(strip.length);
      const node = classify(path);
      if (!node || (node.kind !== "memory" && node.kind !== "index")) {
        const parts = path.split("/");
        const scopeLike = parts[0] === "projects" && parts.length === 3 ? parts[1] : null;
        results.push({
          path,
          status: path.endsWith(".md") ? "invalid" : "skipped",
          message: scopeLike && !isValidScope(scopeLike) ? `scope 名稱不正確: ${scopeLike}` : path.endsWith(".md") ? PATH_HELP : "不是記憶檔, 略過",
        });
        continue;
      }
      if (node.kind === "index") {
        results.push({ path, status: "skipped", message: "MEMORY.md 由伺服器重新產生" });
        continue;
      }
      let content: string;
      try {
        content = strFromU8(entries[name]!);
      } catch {
        results.push({ path, status: "invalid", message: "不是 UTF-8 文字檔" });
        continue;
      }
      const list = byScope.get(node.scope) ?? [];
      list.push({ filename: `${node.name}.md`, content, path });
      byScope.set(node.scope, list);
    }
    for (const [scope, files] of byScope) {
      const res = await this.store.importFiles(scope, files, { overwrite: opts.overwrite, source: "import" });
      res.results.forEach((r, i) => {
        const conflict = r.status === "conflict" ? `已有內容不同的同名記憶 (未覆寫; 勾選「覆寫」再匯入一次即可取代)` : undefined;
        results.push({ path: files[i]!.path, status: r.status, ...(conflict ? { message: conflict } : r.message ? { message: r.message } : {}), ...(r.errors ? { errors: r.errors } : {}) });
      });
      if (res.results.some((r) => r.status === "created" || r.status === "updated")) {
        await this.db.prepare(`DELETE FROM directories WHERE user_id = ? AND path = ?`).bind(this.userId, scopeDir(scope)).run();
      }
    }
    const counts: Record<string, number> = {};
    for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
    return { results, counts };
  }
}

