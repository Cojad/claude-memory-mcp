/**
 * Per-account storage quotas (registration is open, so every account is capped).
 * Configured with the wrangler.jsonc vars MAX_MEMORIES_PER_USER and
 * MAX_TOTAL_BYTES_PER_USER; a missing or invalid value falls back to the default.
 *
 * What counts: live memory files (not the generated MEMORY.md, not soft-deleted files,
 * not version history). Enforced in MemoryStore.writeMemory, the single write path of
 * MCP remember / import_memory_files, the file API and zip import.
 */

export interface Quota {
  /** Max live memory files per account. */
  maxMemories: number;
  /** Max total UTF-8 bytes of live memory files per account. */
  maxBytes: number;
}

export const DEFAULT_QUOTA: Quota = { maxMemories: 2000, maxBytes: 10 * 1024 * 1024 };

function positiveInt(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function quotaFromEnv(env: { MAX_MEMORIES_PER_USER?: unknown; MAX_TOTAL_BYTES_PER_USER?: unknown }): Quota {
  return {
    maxMemories: positiveInt(env.MAX_MEMORIES_PER_USER, DEFAULT_QUOTA.maxMemories),
    maxBytes: positiveInt(env.MAX_TOTAL_BYTES_PER_USER, DEFAULT_QUOTA.maxBytes),
  };
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${Math.round((n / 1024 / 1024) * 10) / 10} MB`;
  if (n >= 1024) return `${Math.round((n / 1024) * 10) / 10} KB`;
  return `${n} bytes`;
}

export interface Usage {
  memories: number;
  bytes: number;
}

/** Live memory files of a user (MEMORY.md excluded). */
export async function getUsage(db: D1Database, userId: string): Promise<Usage> {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(length(CAST(content AS BLOB))), 0) AS b FROM files
       WHERE user_id = ? AND deleted_at IS NULL AND path NOT LIKE '%/MEMORY.md'`,
    )
    .bind(userId)
    .first<{ n: number; b: number }>();
  return { memories: r?.n ?? 0, bytes: r?.b ?? 0 };
}

/**
 * Check one write. `oldBytes` is the size of the live file being replaced (null for a new
 * or revived memory). Shrinking or same-size updates are always allowed, so an account
 * over a lowered quota can still tidy up. Returns a Chinese error message, or null.
 */
export function quotaProblem(q: Quota, usage: Usage, oldBytes: number | null, newBytes: number): string | null {
  if (oldBytes === null && usage.memories >= q.maxMemories) {
    return `已達每個帳號的記憶數量上限 (${q.maxMemories} 條), 沒有存檔。請先刪除或合併 (consolidate) 不需要的記憶。`;
  }
  const after = usage.bytes - (oldBytes ?? 0) + newBytes;
  if (newBytes > (oldBytes ?? 0) && after > q.maxBytes) {
    return `已達每個帳號的儲存容量上限 (${formatBytes(q.maxBytes)}; 目前已用 ${formatBytes(usage.bytes)}), 沒有存檔。請先刪除或精簡不需要的記憶。`;
  }
  return null;
}
