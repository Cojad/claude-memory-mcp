// Storage layer for memory files over D1.
//
// `files` is the source of truth. Writing a memory:
//   validate → serialize → upsert file (version bump, old content → file_versions)
//   → upsert memory_index + memory_fts (same D1 batch, i.e. one transaction)
//   → regenerate the scope's MEMORY.md (generated only).
// Every query is scoped by userId.

import { buildIndex, normalizeMemory, parseMemoryFile, serializeMemory, validateMemory } from "../memory/format";
import { indexPath, isValidScope, memoryPath, normalizeScope, parsePath } from "../memory/paths";
import {
  DEFAULT_INDEX_LIMITS,
  GLOBAL_SCOPE,
  type IndexEntry,
  type IndexLimits,
  type Memory,
  type MemoryType,
  type ValidationError,
} from "../memory/types";
import { DEFAULT_QUOTA, getUsage, quotaProblem, type Quota } from "./quota";
import { ftsPhrase, ftsQueryFromText, likeEscape, memorySimilarity, queryTerms } from "./text";

export type WriteSource = "chat" | "code-cloud" | "code-cli" | "import" | "web";

export interface StoredMemory {
  scope: string;
  name: string;
  path: string;
  type: MemoryType;
  description: string;
  related: string[];
  source: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** Full native file content (frontmatter + body). */
  content: string;
  bodyChars: number;
}

export interface DuplicateCandidate {
  scope: string;
  name: string;
  description: string;
  similarity: number;
}

export type RememberResult =
  | {
      ok: true;
      status: "created" | "updated" | "unchanged";
      scope: string;
      name: string;
      path: string;
      version: number;
      possibleDuplicates: DuplicateCandidate[];
      /** Memories left out of this scope's MEMORY.md because of the size limits. */
      indexOmitted: number;
    }
  | { ok: false; errors: ValidationError[] };

export class StoreError extends Error {
  constructor(
    message: string,
    readonly code: "invalid_scope" | "not_found" | "invalid_path" | "conflict",
  ) {
    super(message);
  }
}

/** Normalize + validate a scope name; throws StoreError. */
export function resolveScope(raw: string | undefined | null): string {
  const input = (raw ?? "").trim() || GLOBAL_SCOPE;
  let scope: unknown;
  try {
    scope = normalizeScope(input);
  } catch {
    scope = null;
  }
  if (typeof scope !== "string" || !isValidScope(scope)) {
    throw new StoreError(
      `Invalid scope "${input}". Use "global" or the project's git remote repo name (folder name if no remote), e.g. "claude-memory-mcp".`,
      "invalid_scope",
    );
  }
  return scope;
}

interface FileRow {
  id: number;
  path: string;
  content: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface IndexRow {
  id: number;
  scope: string;
  name: string;
  path: string;
  version: number;
  content: string;
  type: MemoryType;
  description: string;
  related: string;
  source: string | null;
  body_chars: number;
  created_at: string;
  updated_at: string;
}

const DUPLICATE_THRESHOLD = 0.35;

const utf8 = new TextEncoder();
function utf8Bytes(s: string): number {
  return utf8.encode(s).length;
}

function fullText(m: Memory): string {
  return [m.body, m.why ?? "", m.howToApply ?? ""].join("\n");
}

function sameMemory(a: Memory, b: Memory): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.type === b.type &&
    a.body.trim() === b.body.trim() &&
    (a.why ?? "").trim() === (b.why ?? "").trim() &&
    (a.howToApply ?? "").trim() === (b.howToApply ?? "").trim() &&
    JSON.stringify([...a.related].sort()) === JSON.stringify([...b.related].sort())
  );
}

export class MemoryStore {
  constructor(
    readonly db: D1Database,
    readonly userId: string,
    private readonly now: () => Date = () => new Date(),
    readonly quota: Quota = DEFAULT_QUOTA,
  ) {}

  // ---------------------------------------------------------------- files

  async getFile(path: string, includeDeleted = false): Promise<FileRow | null> {
    return this.db
      .prepare(
        `SELECT id, path, content, version, created_at, updated_at, deleted_at FROM files
         WHERE user_id = ? AND path = ? ${includeDeleted ? "" : "AND deleted_at IS NULL"}
         ORDER BY (deleted_at IS NULL) DESC, id DESC LIMIT 1`,
      )
      .bind(this.userId, path)
      .first<FileRow>();
  }

  async listFileVersions(path: string): Promise<{ version: number; content: string; writtenAt: string; replacedAt: string }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT version, content, written_at, replaced_at FROM file_versions
         WHERE user_id = ? AND path = ? ORDER BY version ASC, id ASC`,
      )
      .bind(this.userId, path)
      .all<{ version: number; content: string; written_at: string; replaced_at: string }>();
    return results.map((r) => ({ version: r.version, content: r.content, writtenAt: r.written_at, replacedAt: r.replaced_at }));
  }

  // ---------------------------------------------------------------- write

  /**
   * Create or update a memory (same scope + name = update).
   * `memory.modified` is set by the server.
   */
  async remember(scopeRaw: string, memory: Memory, source: WriteSource): Promise<RememberResult> {
    const scope = resolveScope(scopeRaw);
    const res = await this.writeMemory(scope, memory, source, { checkDuplicates: true });
    if (!res.ok) return res;
    const indexOmitted = await this.regenerateIndex(scope);
    return { ...res, indexOmitted };
  }

  /** Write without regenerating the index (used by remember and import). */
  private async writeMemory(
    scope: string,
    input: Memory,
    source: WriteSource,
    opts: { checkDuplicates: boolean },
  ): Promise<Exclude<RememberResult, { ok: true; indexOmitted: number }> | (Omit<Extract<RememberResult, { ok: true }>, "indexOmitted">)> {
    const nowIso = this.now().toISOString();
    const memory: Memory = normalizeMemory({
      ...input,
      name: input.name.trim(),
      description: input.description.trim(),
      related: input.related ?? [],
      modified: nowIso,
    });
    const filename = `${memory.name}.md`;
    if (memory.name.toUpperCase() === "MEMORY") {
      return { ok: false, errors: [{ field: "name", message: "MEMORY.md is generated by the server and cannot be written." }] };
    }
    const errors = validateMemory(memory, filename);
    if (errors.length > 0) return { ok: false, errors };

    let path: string;
    try {
      path = memoryPath(scope, memory.name);
    } catch (e) {
      return { ok: false, errors: [{ field: "path", message: e instanceof Error ? e.message : String(e) }] };
    }
    const content = serializeMemory(memory);
    const fullBody = fullText(memory);

    const existing = await this.getFile(path, true);
    if (existing && existing.deleted_at === null) {
      const parsed = parseMemoryFile(existing.content, filename);
      if (parsed.ok && sameMemory(parsed.memory, memory)) {
        return { ok: true, status: "unchanged", scope, name: memory.name, path, version: existing.version, possibleDuplicates: [] };
      }
    }

    const live = existing && existing.deleted_at === null ? existing : null;
    const problem = quotaProblem(this.quota, await getUsage(this.db, this.userId), live ? utf8Bytes(live.content) : null, utf8Bytes(content));
    if (problem) return { ok: false, errors: [{ field: "quota", message: problem }] };

    const possibleDuplicates = opts.checkDuplicates ? await this.findDuplicates(scope, memory) : [];

    const stmts: D1PreparedStatement[] = [];
    let version: number;
    let status: "created" | "updated";
    if (existing) {
      version = existing.version + 1;
      status = existing.deleted_at === null ? "updated" : "created";
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO file_versions (file_id, user_id, path, version, content, written_at, replaced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(existing.id, this.userId, path, existing.version, existing.content, existing.updated_at, nowIso),
        this.db
          .prepare(
            `UPDATE files SET content = ?, version = ?, updated_at = ?, deleted_at = NULL, delete_reason = NULL
             WHERE id = ? AND user_id = ?`,
          )
          .bind(content, version, nowIso, existing.id, this.userId),
      );
    } else {
      version = 1;
      status = "created";
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO files (user_id, path, content, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`,
          )
          .bind(this.userId, path, content, nowIso, nowIso),
      );
    }
    stmts.push(
      this.db
        .prepare(
          `DELETE FROM memory_fts WHERE rowid = (SELECT id FROM memory_index WHERE user_id = ? AND scope = ? AND name = ?)`,
        )
        .bind(this.userId, scope, memory.name),
      this.db
        .prepare(
          `INSERT INTO memory_index (user_id, scope, name, path, type, description, related, source, body_chars, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, scope, name) DO UPDATE SET path = excluded.path, type = excluded.type, description = excluded.description,
             related = excluded.related, source = excluded.source, body_chars = excluded.body_chars,
             updated_at = excluded.updated_at`,
        )
        .bind(
          this.userId,
          scope,
          memory.name,
          path,
          memory.type,
          memory.description,
          JSON.stringify(memory.related),
          source,
          [...memory.body.trim()].length,
          existing && existing.deleted_at === null ? existing.created_at : nowIso,
          nowIso,
        ),
      this.db
        .prepare(
          `INSERT INTO memory_fts (rowid, name, description, body)
           SELECT id, ?, ?, ? FROM memory_index WHERE user_id = ? AND scope = ? AND name = ?`,
        )
        .bind(memory.name, memory.description, fullBody, this.userId, scope, memory.name),
    );
    await this.db.batch(stmts);
    return { ok: true, status, scope, name: memory.name, path, version, possibleDuplicates };
  }

  /** Soft delete. The file row keeps its content and version (restorable). */
  async forget(scopeRaw: string, name: string, reason: string): Promise<{ path: string; version: number; indexOmitted: number }> {
    const scope = resolveScope(scopeRaw);
    let path: string;
    try {
      path = memoryPath(scope, name);
    } catch {
      throw new StoreError(`No memory "${name}" in scope "${scope}".`, "not_found");
    }
    const file = await this.getFile(path);
    if (!file) throw new StoreError(`No memory "${name}" in scope "${scope}".`, "not_found");
    const nowIso = this.now().toISOString();
    await this.db.batch([
      this.db
        .prepare(`UPDATE files SET deleted_at = ?, delete_reason = ? WHERE id = ? AND user_id = ?`)
        .bind(nowIso, reason, file.id, this.userId),
      this.db
        .prepare(
          `DELETE FROM memory_fts WHERE rowid = (SELECT id FROM memory_index WHERE user_id = ? AND scope = ? AND name = ?)`,
        )
        .bind(this.userId, scope, name),
      this.db.prepare(`DELETE FROM memory_index WHERE user_id = ? AND scope = ? AND name = ?`).bind(this.userId, scope, name),
    ]);
    const indexOmitted = await this.regenerateIndex(scope);
    return { path, version: file.version, indexOmitted };
  }

  // ---------------------------------------------------------------- index

  async indexEntries(scope: string): Promise<IndexEntry[]> {
    const { results } = await this.db
      .prepare(
        `SELECT name, description, type, updated_at FROM memory_index WHERE user_id = ? AND scope = ?
         ORDER BY updated_at DESC, name ASC`,
      )
      .bind(this.userId, scope)
      .all<{ name: string; description: string; type: MemoryType; updated_at: string }>();
    return results.map((r) => ({ name: r.name, description: r.description, type: r.type, updatedAt: r.updated_at }));
  }

  /**
   * Regenerate projects/<scope>/MEMORY.md (or global/MEMORY.md) from memory_index.
   * Returns how many entries were omitted because of the size limits.
   * MEMORY.md is never versioned; it is derived data stored as a file so the
   * editor / export see the same tree as native Claude Code.
   */
  async regenerateIndex(scope: string, limits: IndexLimits = DEFAULT_INDEX_LIMITS): Promise<number> {
    const entries = await this.indexEntries(scope);
    const path = indexPath(scope);
    const nowIso = this.now().toISOString();
    const existing = await this.getFile(path);
    if (entries.length === 0) {
      if (existing) {
        await this.db
          .prepare(`UPDATE files SET deleted_at = ?, delete_reason = 'empty index' WHERE id = ? AND user_id = ?`)
          .bind(nowIso, existing.id, this.userId)
          .run();
      }
      return 0;
    }
    const { content, omitted } = buildIndex(entries, limits);
    if (existing) {
      if (existing.content !== content) {
        await this.db
          .prepare(`UPDATE files SET content = ?, version = version + 1, updated_at = ? WHERE id = ? AND user_id = ?`)
          .bind(content, nowIso, existing.id, this.userId)
          .run();
      }
    } else {
      const deleted = await this.getFile(path, true);
      if (deleted) {
        await this.db
          .prepare(
            `UPDATE files SET content = ?, version = version + 1, updated_at = ?, deleted_at = NULL, delete_reason = NULL
             WHERE id = ? AND user_id = ?`,
          )
          .bind(content, nowIso, deleted.id, this.userId)
          .run();
      } else {
        await this.db
          .prepare(`INSERT INTO files (user_id, path, content, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`)
          .bind(this.userId, path, content, nowIso, nowIso)
          .run();
      }
    }
    return omitted;
  }

  /** Stored MEMORY.md content of a scope ("" if the scope has no memories). */
  async getIndexFile(scope: string): Promise<string> {
    const f = await this.getFile(indexPath(resolveScope(scope)));
    return f?.content ?? "";
  }

  // ---------------------------------------------------------------- read

  private rowsToMemories(rows: IndexRow[]): StoredMemory[] {
    return rows.map((r) => {
      let related: string[] = [];
      try {
        related = JSON.parse(r.related) as string[];
      } catch {
        related = [];
      }
      return {
        scope: r.scope,
        name: r.name,
        path: r.path,
        type: r.type,
        description: r.description,
        related,
        source: r.source,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        version: r.version,
        content: r.content,
        bodyChars: r.body_chars,
      };
    });
  }

  /** memory_index joined with the live file row. */
  private static readonly FROM =
    "memory_index mi JOIN files f ON f.user_id = mi.user_id AND f.path = mi.path AND f.deleted_at IS NULL";
  private static readonly INDEX_COLS =
    "mi.id, mi.scope, mi.name, mi.path, mi.type, mi.description, mi.related, mi.source, mi.body_chars, mi.created_at, mi.updated_at, f.version, f.content";

  /** List memories (no full-text query), newest first. */
  async listMemories(opts: { scopes?: string[]; type?: MemoryType; names?: string[]; limit?: number } = {}): Promise<StoredMemory[]> {
    const where = ["mi.user_id = ?"];
    const binds: unknown[] = [this.userId];
    if (opts.scopes && opts.scopes.length > 0) {
      where.push(`mi.scope IN (${opts.scopes.map(() => "?").join(",")})`);
      binds.push(...opts.scopes);
    }
    if (opts.type) {
      where.push("mi.type = ?");
      binds.push(opts.type);
    }
    if (opts.names && opts.names.length > 0) {
      where.push(`mi.name IN (${opts.names.map(() => "?").join(",")})`);
      binds.push(...opts.names);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
    const { results } = await this.db
      .prepare(
        `SELECT ${MemoryStore.INDEX_COLS} FROM ${MemoryStore.FROM} WHERE ${where.join(" AND ")}
         ORDER BY mi.updated_at DESC, mi.name ASC LIMIT ?`,
      )
      .bind(...binds, limit)
      .all<IndexRow>();
    return this.rowsToMemories(results);
  }

  /**
   * Full-text search. Terms >= 3 chars use FTS5 (trigram), shorter terms use LIKE.
   * Ranked by number of matched terms, then bm25, then recency.
   */
  async search(query: string, opts: { scopes?: string[]; type?: MemoryType; limit?: number } = {}): Promise<StoredMemory[]> {
    const terms = queryTerms(query);
    if (terms.length === 0) return this.listMemories(opts);
    const score = new Map<number, { hits: number; bm25: number }>();
    const bump = (id: number, bm25: number) => {
      const s = score.get(id) ?? { hits: 0, bm25: 0 };
      s.hits += 1;
      s.bm25 += bm25;
      score.set(id, s);
    };
    for (const term of terms) {
      if ([...term].length >= 3) {
        const { results } = await this.db
          .prepare(
            `SELECT mi.id AS id, bm25(memory_fts) AS rank FROM memory_fts
             JOIN memory_index mi ON mi.id = memory_fts.rowid
             WHERE memory_fts MATCH ? AND mi.user_id = ? LIMIT 200`,
          )
          .bind(ftsPhrase(term), this.userId)
          .all<{ id: number; rank: number }>();
        for (const r of results) bump(r.id, r.rank);
      } else {
        const pat = `%${likeEscape(term)}%`;
        const { results } = await this.db
          .prepare(
            `SELECT mi.id AS id FROM memory_index mi
             JOIN files f ON f.user_id = mi.user_id AND f.path = mi.path AND f.deleted_at IS NULL
             WHERE mi.user_id = ? AND (lower(mi.name) LIKE ? ESCAPE '\\' OR lower(mi.description) LIKE ? ESCAPE '\\'
               OR lower(f.content) LIKE ? ESCAPE '\\') LIMIT 200`,
          )
          .bind(this.userId, pat, pat, pat)
          .all<{ id: number }>();
        for (const r of results) bump(r.id, 0);
      }
    }
    if (score.size === 0) return [];
    const ids = [...score.keys()];
    const where = [`mi.user_id = ?`, `mi.id IN (${ids.map(() => "?").join(",")})`];
    const binds: unknown[] = [this.userId, ...ids];
    if (opts.scopes && opts.scopes.length > 0) {
      where.push(`mi.scope IN (${opts.scopes.map(() => "?").join(",")})`);
      binds.push(...opts.scopes);
    }
    if (opts.type) {
      where.push("mi.type = ?");
      binds.push(opts.type);
    }
    const { results } = await this.db
      .prepare(`SELECT ${MemoryStore.INDEX_COLS} FROM ${MemoryStore.FROM} WHERE ${where.join(" AND ")}`)
      .bind(...binds)
      .all<IndexRow>();
    results.sort((a, b) => {
      const sa = score.get(a.id)!;
      const sb = score.get(b.id)!;
      return sb.hits - sa.hits || sa.bm25 - sb.bm25 || b.updated_at.localeCompare(a.updated_at);
    });
    const limit = Math.max(1, Math.min(opts.limit ?? 10, 100));
    return this.rowsToMemories(results.slice(0, limit));
  }

  /**
   * Likely duplicates of `memory` (other names), searched in its scope and global.
   * FTS retrieves candidates; a feature-overlap similarity filters them.
   */
  async findDuplicates(scope: string, memory: Memory, max = 3): Promise<DuplicateCandidate[]> {
    const q = ftsQueryFromText(`${memory.name.replace(/-/g, " ")} ${memory.description} ${memory.body}`);
    if (!q) return [];
    const scopes = scope === GLOBAL_SCOPE ? [GLOBAL_SCOPE] : [scope, GLOBAL_SCOPE];
    const { results } = await this.db
      .prepare(
        `SELECT mi.scope, mi.name, mi.description, memory_fts.body AS body FROM memory_fts
         JOIN memory_index mi ON mi.id = memory_fts.rowid
         WHERE memory_fts MATCH ? AND mi.user_id = ? AND mi.scope IN (${scopes.map(() => "?").join(",")})
         ORDER BY bm25(memory_fts) LIMIT 15`,
      )
      .bind(q, this.userId, ...scopes)
      .all<{ scope: string; name: string; description: string; body: string }>();
    const self = { description: memory.description, text: fullText(memory) };
    return results
      .filter((r) => !(r.scope === scope && r.name === memory.name))
      .map((r) => ({
        scope: r.scope,
        name: r.name,
        description: r.description,
        similarity: Math.round(memorySimilarity(self, { description: r.description, text: r.body }) * 100) / 100,
      }))
      .filter((c) => c.similarity >= DUPLICATE_THRESHOLD)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, max);
  }

  async listScopes(): Promise<{ scope: string; count: number; lastUpdated: string }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT scope, COUNT(*) AS count, MAX(updated_at) AS last_updated FROM memory_index
         WHERE user_id = ? GROUP BY scope ORDER BY (scope = 'global') DESC, last_updated DESC`,
      )
      .bind(this.userId)
      .all<{ scope: string; count: number; last_updated: string }>();
    return results.map((r) => ({ scope: r.scope, count: r.count, lastUpdated: r.last_updated }));
  }

  // ---------------------------------------------------------------- import

  async importFiles(
    scopeRaw: string,
    files: { filename: string; content: string }[],
    opts: { overwrite?: boolean; source?: WriteSource } = {},
  ): Promise<{
    scope: string;
    results: { filename: string; status: "created" | "updated" | "unchanged" | "skipped" | "conflict" | "invalid"; message?: string; errors?: ValidationError[] }[];
    indexOmitted: number;
  }> {
    const scope = resolveScope(scopeRaw);
    const results: Awaited<ReturnType<MemoryStore["importFiles"]>>["results"] = [];
    let wrote = false;
    for (const f of files) {
      const filename = f.filename.split(/[\\/]/).pop() ?? f.filename;
      if (filename.toUpperCase() === "MEMORY.MD") {
        results.push({ filename, status: "skipped", message: "MEMORY.md is regenerated by the server." });
        continue;
      }
      const parsed = parseMemoryFile(f.content, filename);
      if (!parsed.ok) {
        results.push({ filename, status: "invalid", errors: parsed.errors });
        continue;
      }
      if (!opts.overwrite) {
        const existing = await this.getFile(memoryPathSafe(scope, parsed.memory.name) ?? "");
        if (existing) {
          const cur = parseMemoryFile(existing.content, filename);
          if (!(cur.ok && sameMemory(cur.memory, parsed.memory))) {
            results.push({
              filename,
              status: "conflict",
              message: `A different "${parsed.memory.name}" already exists in scope "${scope}" (version ${existing.version}). Re-run with overwrite=true to replace it, or merge with remember.`,
            });
            continue;
          }
        }
      }
      const res = await this.writeMemory(scope, parsed.memory, opts.source ?? "import", { checkDuplicates: false });
      if (!res.ok) results.push({ filename, status: "invalid", errors: res.errors });
      else {
        if (res.status !== "unchanged") wrote = true;
        results.push({ filename, status: res.status });
      }
    }
    const indexOmitted = wrote ? await this.regenerateIndex(scope) : 0;
    return { scope, results, indexOmitted };
  }

  // ---------------------------------------------------------------- consolidate

  async consolidationMaterials(
    scopeRaw: string,
    opts: { staleDays?: number; shortChars?: number } = {},
  ): Promise<{
    scope: string;
    index: string;
    indexOmitted: number;
    memories: { name: string; type: MemoryType; description: string; updatedAt: string; bodyChars: number }[];
    duplicateGroups: { names: string[]; similarity: number }[];
    staleProjects: { name: string; updatedAt: string; ageDays: number }[];
    short: { name: string; bodyChars: number }[];
  }> {
    const scope = resolveScope(scopeRaw);
    const staleDays = opts.staleDays ?? 90;
    const shortChars = opts.shortChars ?? 40;
    const all = await this.listMemories({ scopes: [scope], limit: 200 });
    const indexOmitted = await this.regenerateIndex(scope);
    const index = await this.getIndexFile(scope);
    const now = this.now().getTime();

    // Duplicate groups: union-find over pairs above the similarity threshold.
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      const p = parent.get(x);
      if (p === undefined || p === x) return x;
      const r = find(p);
      parent.set(x, r);
      return r;
    };
    const pairs: { a: string; b: string; similarity: number }[] = [];
    for (const m of all) {
      const parsed = parseMemoryFile(m.content, `${m.name}.md`);
      if (!parsed.ok) continue;
      for (const d of await this.findDuplicates(scope, parsed.memory, 5)) {
        if (d.scope !== scope) continue;
        pairs.push({ a: m.name, b: d.name, similarity: d.similarity });
        const ra = find(m.name);
        const rb = find(d.name);
        if (ra !== rb) parent.set(ra, rb);
      }
    }
    const groups = new Map<string, { names: Set<string>; similarity: number }>();
    for (const p of pairs) {
      const root = find(p.a);
      const g = groups.get(root) ?? { names: new Set<string>(), similarity: 0 };
      g.names.add(p.a).add(p.b);
      g.similarity = Math.max(g.similarity, p.similarity);
      groups.set(root, g);
    }
    const duplicateGroups = [...groups.values()].map((g) => ({ names: [...g.names].sort(), similarity: g.similarity }));

    return {
      scope,
      index,
      indexOmitted,
      memories: all.map((m) => ({ name: m.name, type: m.type, description: m.description, updatedAt: m.updatedAt, bodyChars: m.bodyChars })),
      duplicateGroups,
      staleProjects: all
        .filter((m) => m.type === "project")
        .map((m) => ({ name: m.name, updatedAt: m.updatedAt, ageDays: Math.floor((now - Date.parse(m.updatedAt)) / 86_400_000) }))
        .filter((m) => m.ageDays > staleDays),
      short: all.filter((m) => m.bodyChars < shortChars).map((m) => ({ name: m.name, bodyChars: m.bodyChars })),
    };
  }

  /** Rebuild memory_index + memory_fts for this user from `files` (derived data). */
  async rebuildDerived(): Promise<number> {
    const { results } = await this.db
      .prepare(`SELECT path, content, updated_at, created_at FROM files WHERE user_id = ? AND deleted_at IS NULL`)
      .bind(this.userId)
      .all<{ path: string; content: string; updated_at: string; created_at: string }>();
    await this.db.batch([
      this.db
        .prepare(`DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM memory_index WHERE user_id = ?)`)
        .bind(this.userId),
      this.db.prepare(`DELETE FROM memory_index WHERE user_id = ?`).bind(this.userId),
    ]);
    let n = 0;
    for (const f of results) {
      const p = parsePath(f.path);
      if (!p || p.isIndex || !p.name) continue;
      const parsed = parseMemoryFile(f.content, `${p.name}.md`);
      if (!parsed.ok) continue;
      const m = parsed.memory;
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO memory_index (user_id, scope, name, path, type, description, related, source, body_chars, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          )
          .bind(this.userId, p.scope, m.name, f.path, m.type, m.description, JSON.stringify(m.related), [...m.body.trim()].length, f.created_at, f.updated_at),
        this.db
          .prepare(
            `INSERT INTO memory_fts (rowid, name, description, body)
             SELECT id, ?, ?, ? FROM memory_index WHERE user_id = ? AND scope = ? AND name = ?`,
          )
          .bind(m.name, m.description, fullText(m), this.userId, p.scope, m.name),
      ]);
      n++;
    }
    return n;
  }
}

function memoryPathSafe(scope: string, name: string): string | null {
  try {
    return memoryPath(scope, name);
  } catch {
    return null;
  }
}
