export const MEMORY_MODES = ["split", "mcp_only", "local_first"] as const;
export type MemoryMode = (typeof MEMORY_MODES)[number];

export interface Preferences {
  /** Default local-memory mode (PLAN 6). */
  mode: MemoryMode;
  /** Per-scope overrides of `mode`. */
  scopeOverrides: Record<string, MemoryMode>;
  updatedAt: string | null;
}

export const DEFAULT_PREFERENCES: Preferences = { mode: "split", scopeOverrides: {}, updatedAt: null };

function isMode(v: unknown): v is MemoryMode {
  return typeof v === "string" && (MEMORY_MODES as readonly string[]).includes(v);
}

export async function getPreferences(db: D1Database, userId: string): Promise<Preferences> {
  const row = await db
    .prepare(`SELECT mode, scope_overrides, updated_at FROM preferences WHERE user_id = ?`)
    .bind(userId)
    .first<{ mode: string; scope_overrides: string; updated_at: string }>();
  if (!row) return { ...DEFAULT_PREFERENCES, scopeOverrides: {} };
  const overrides: Record<string, MemoryMode> = {};
  try {
    const parsed = JSON.parse(row.scope_overrides) as Record<string, unknown>;
    for (const [k, v] of Object.entries(parsed)) if (isMode(v)) overrides[k] = v;
  } catch {
    // ignore corrupt JSON
  }
  return { mode: isMode(row.mode) ? row.mode : "split", scopeOverrides: overrides, updatedAt: row.updated_at };
}

export interface PreferencesUpdate {
  /** New default mode. */
  mode?: MemoryMode;
  /** Per-scope changes; null removes the override. */
  scopeOverrides?: Record<string, MemoryMode | null>;
}

export async function setPreferences(db: D1Database, userId: string, update: PreferencesUpdate): Promise<Preferences> {
  const current = await getPreferences(db, userId);
  const next: Preferences = {
    mode: update.mode ?? current.mode,
    scopeOverrides: { ...current.scopeOverrides },
    updatedAt: new Date().toISOString(),
  };
  for (const [scope, mode] of Object.entries(update.scopeOverrides ?? {})) {
    if (mode === null) delete next.scopeOverrides[scope];
    else next.scopeOverrides[scope] = mode;
  }
  await db
    .prepare(
      `INSERT INTO preferences (user_id, mode, scope_overrides, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET mode = excluded.mode, scope_overrides = excluded.scope_overrides,
         updated_at = excluded.updated_at`,
    )
    .bind(userId, next.mode, JSON.stringify(next.scopeOverrides), next.updatedAt)
    .run();
  return next;
}

/** Mode in effect for a scope (override, else default). */
export function effectiveMode(prefs: Preferences, scope?: string | null): MemoryMode {
  return (scope && prefs.scopeOverrides[scope]) || prefs.mode;
}
