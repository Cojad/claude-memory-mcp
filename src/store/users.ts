export interface EnsureUserOptions {
  displayName?: string;
  email?: string;
  role?: "admin" | "user";
}

/** Create the user row if missing (idempotent). */
export async function ensureUser(db: D1Database, userId: string, opts: EnsureUserOptions = {}): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (id, display_name, email, role, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(userId, opts.displayName ?? null, opts.email ?? null, opts.role ?? "user", new Date().toISOString())
    .run();
}
