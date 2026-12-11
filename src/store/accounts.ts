/**
 * Accounts: users, login identities, web sessions and account deletion (migrations 0002,
 * 0004). All rules about who may get an account live here:
 *
 * - Sign-in is GitHub or Google only (password login was removed in migration 0004).
 * - An identity (provider + subject) belongs to exactly one user; a user has at most
 *   one identity per provider.
 * - Registration is open: the first sign-in of an unknown identity creates a new account.
 * - Accounts are never linked by email. A new identity creates a new account, or is
 *   linked explicitly from a signed-in session.
 * - The first GitHub sign-in whose login equals ADMIN_GITHUB_LOGIN (case-insensitive)
 *   becomes the admin, but only while no admin exists.
 */
import type { GrantSummary, ListOptions, ListResult } from "@cloudflare/workers-oauth-provider";
import { randomToken, sha256Hex } from "../web/crypto";

export type Provider = "github" | "google";
export const PROVIDERS: readonly Provider[] = ["github", "google"];

export interface UserRow {
  id: string;
  display_name: string | null;
  email: string | null;
  role: "admin" | "user";
  created_at: string;
}

export interface IdentityRow {
  id: number;
  user_id: string;
  provider: Provider;
  provider_subject: string;
  email: string | null;
  display: string | null;
  created_at: string;
  last_login_at: string | null;
}

/** What an external provider tells us about the person. */
export interface ExternalProfile {
  provider: Provider;
  subject: string;
  email?: string | null;
  /** GitHub login / Google name */
  display?: string | null;
  name?: string | null;
}

export class AccountError extends Error {
  constructor(
    readonly code: "identity_taken" | "provider_already_linked" | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "AccountError";
  }
}

type Now = () => Date;
const systemNow: Now = () => new Date();

// ---------------------------------------------------------------------------
// Users & identities

export async function getUser(db: D1Database, userId: string): Promise<UserRow | null> {
  return db.prepare(`SELECT id, display_name, email, role, created_at FROM users WHERE id = ?`).bind(userId).first<UserRow>();
}

export async function listUsers(db: D1Database): Promise<(UserRow & { providers: string | null })[]> {
  const r = await db
    .prepare(
      `SELECT u.id, u.display_name, u.email, u.role, u.created_at,
              (SELECT group_concat(provider, ',') FROM identities i WHERE i.user_id = u.id) AS providers
       FROM users u ORDER BY u.created_at`,
    )
    .all<UserRow & { providers: string | null }>();
  return r.results;
}

export async function hasAdmin(db: D1Database): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS x FROM users WHERE role = 'admin' LIMIT 1`).first()) !== null;
}

export async function findIdentity(db: D1Database, provider: Provider, subject: string): Promise<IdentityRow | null> {
  return db.prepare(`SELECT * FROM identities WHERE provider = ? AND provider_subject = ?`).bind(provider, subject).first<IdentityRow>();
}

export async function listIdentities(db: D1Database, userId: string): Promise<IdentityRow[]> {
  const r = await db.prepare(`SELECT * FROM identities WHERE user_id = ? ORDER BY created_at`).bind(userId).all<IdentityRow>();
  return r.results;
}

export async function touchIdentity(db: D1Database, id: number, now: Now = systemNow): Promise<void> {
  await db.prepare(`UPDATE identities SET last_login_at = ? WHERE id = ?`).bind(now().toISOString(), id).run();
}

function identityInsert(db: D1Database, userId: string, p: ExternalProfile, at: string): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO identities (user_id, provider, provider_subject, email, display, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(userId, p.provider, p.subject, p.email ?? null, p.display ?? null, at);
}

function isUniqueViolation(e: unknown): boolean {
  return /UNIQUE constraint failed/i.test(String((e as Error)?.message ?? e));
}

/** Create a user with a first identity (one D1 batch). */
async function createUserWithIdentity(db: D1Database, p: ExternalProfile, role: "admin" | "user", now: Now): Promise<string> {
  const userId = crypto.randomUUID();
  const at = now().toISOString();
  try {
    await db.batch([
      db
        .prepare(`INSERT INTO users (id, display_name, email, role, created_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(userId, p.name ?? p.display ?? p.email ?? null, p.email ?? null, role, at),
      identityInsert(db, userId, p, at),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) throw new AccountError("identity_taken", "這個登入方式已經屬於另一個帳號。");
    throw e;
  }
  return userId;
}

/** True if this profile is the bootstrap admin (see the module comment). */
async function isBootstrapAdmin(db: D1Database, p: ExternalProfile, adminLogin: string | undefined): Promise<boolean> {
  if (p.provider !== "github" || !adminLogin?.trim() || !p.display) return false;
  if (p.display.toLowerCase() !== adminLogin.trim().toLowerCase()) return false;
  return !(await hasAdmin(db));
}

/**
 * Sign in with an external identity: an existing identity signs in to its account; an
 * unknown identity creates a new account (open registration). Never matches by email.
 */
export async function signInOrSignUp(
  db: D1Database,
  p: ExternalProfile,
  opts: { adminLogin?: string; now?: Now } = {},
): Promise<{ userId: string; created: boolean }> {
  const now = opts.now ?? systemNow;
  const existing = await findIdentity(db, p.provider, p.subject);
  if (existing) {
    await touchIdentity(db, existing.id, now);
    return { userId: existing.user_id, created: false };
  }
  const role = (await isBootstrapAdmin(db, p, opts.adminLogin)) ? "admin" : "user";
  try {
    return { userId: await createUserWithIdentity(db, p, role, now), created: true };
  } catch (e) {
    // Two first sign-ins of the same identity racing: the loser signs in to the winner's account.
    const again = e instanceof AccountError ? await findIdentity(db, p.provider, p.subject) : null;
    if (again) return { userId: again.user_id, created: false };
    throw e;
  }
}

/** Link another login method to an existing (signed-in) user. Never merges accounts. */
export async function linkIdentity(db: D1Database, userId: string, p: ExternalProfile, now: Now = systemNow): Promise<void> {
  const existing = await findIdentity(db, p.provider, p.subject);
  if (existing) {
    if (existing.user_id === userId) return;
    throw new AccountError("identity_taken", "這個登入方式已經綁定到另一個帳號, 不會自動合併。");
  }
  const own = await db.prepare(`SELECT 1 AS x FROM identities WHERE user_id = ? AND provider = ?`).bind(userId, p.provider).first();
  if (own) throw new AccountError("provider_already_linked", "這個帳號已經綁定了同類型的登入方式。");
  try {
    await identityInsert(db, userId, p, now().toISOString()).run();
  } catch (e) {
    if (isUniqueViolation(e)) throw new AccountError("identity_taken", "這個登入方式已經綁定到另一個帳號。");
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Account deletion

/** The part of workers-oauth-provider's OAuthHelpers that account deletion needs. */
export interface GrantRevoker {
  listUserGrants(userId: string, options?: ListOptions): Promise<ListResult<GrantSummary>>;
  revokeGrant(grantId: string, userId: string): Promise<void>;
}

/** Revoke every OAuth grant (and with it every access / refresh token) of a user. */
export async function revokeAllGrants(oauth: GrantRevoker, userId: string): Promise<number> {
  // List everything first, then revoke: KV listings are eventually consistent, so
  // re-listing after deletes could show the same grants again.
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const r = await oauth.listUserGrants(userId, { limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const g of r.items) ids.add(g.id);
    cursor = r.cursor;
    if (!cursor) break;
  }
  for (const id of ids) await oauth.revokeGrant(id, userId);
  return ids.size;
}

/** Statements that delete every piece of memory data of a user (children first: D1 enforces foreign keys). */
function memoryDataDeletes(db: D1Database, userId: string): D1PreparedStatement[] {
  const del = (sql: string) => db.prepare(sql).bind(userId);
  return [
    del(`DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM memory_index WHERE user_id = ?)`),
    del(`DELETE FROM memory_index WHERE user_id = ?`),
    del(`DELETE FROM file_versions WHERE user_id = ?`),
    del(`DELETE FROM file_versions WHERE file_id IN (SELECT id FROM files WHERE user_id = ?)`),
    del(`DELETE FROM files WHERE user_id = ?`),
    del(`DELETE FROM directories WHERE user_id = ?`),
  ];
}

/**
 * Permanently delete a user and everything stored for them in D1, in one batch (one
 * transaction): derived search data, memory files and all their versions, folders,
 * preferences, web sessions, login identities and the user row. OAuth grants live in KV:
 * revoke them first with revokeAllGrants (see deleteAccount).
 */
export async function deleteUserData(db: D1Database, userId: string): Promise<void> {
  const del = (sql: string) => db.prepare(sql).bind(userId);
  await db.batch([
    ...memoryDataDeletes(db, userId),
    del(`DELETE FROM preferences WHERE user_id = ?`),
    del(`DELETE FROM web_sessions WHERE user_id = ?`),
    del(`DELETE FROM identities WHERE user_id = ?`),
    del(`DELETE FROM users WHERE id = ?`),
  ]);
}

export interface PurgeCounts {
  /** Rows removed from the version history. */
  versions: number;
  /** Soft-deleted (forgotten) files removed for good. */
  deletedFiles: number;
}

/**
 * 清除全部歷史: delete the whole version history and every soft-deleted file (forgotten
 * memories, deleted files) for good. Live files, the index and preferences are kept, so
 * afterwards only the current state exists. One D1 batch.
 */
export async function purgeHistory(db: D1Database, userId: string): Promise<PurgeCounts> {
  const del = (sql: string) => db.prepare(sql).bind(userId, userId);
  const r = await db.batch([
    db.prepare(`DELETE FROM file_versions WHERE user_id = ?`).bind(userId),
    // Index / FTS rows of paths that have no live file (normally none: forget removes them).
    del(`DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM memory_index WHERE user_id = ?
         AND path NOT IN (SELECT path FROM files WHERE user_id = ? AND deleted_at IS NULL))`),
    del(`DELETE FROM memory_index WHERE user_id = ? AND path NOT IN (SELECT path FROM files WHERE user_id = ? AND deleted_at IS NULL)`),
    db.prepare(`DELETE FROM files WHERE user_id = ? AND deleted_at IS NOT NULL`).bind(userId),
  ]);
  const changes = (i: number) => r[i]?.meta.changes ?? 0;
  return { versions: changes(0), deletedFiles: changes(3) };
}

export interface ResetCounts {
  /** Live memory files (MEMORY.md not counted). */
  memories: number;
  /** Soft-deleted files. */
  deletedFiles: number;
  versions: number;
}

/**
 * 重置記憶: delete ALL memory data of a user (live and deleted files, generated MEMORY.md,
 * versions, index, FTS, empty folders) in one batch. The account, its login methods,
 * sessions, OAuth grants and preferences stay: connectors keep working on an empty memory.
 */
export async function resetMemories(db: D1Database, userId: string): Promise<ResetCounts> {
  const c = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM files WHERE user_id = ?1 AND deleted_at IS NULL AND path NOT LIKE '%/MEMORY.md') AS memories,
         (SELECT COUNT(*) FROM files WHERE user_id = ?1 AND deleted_at IS NOT NULL) AS deleted_files`,
    )
    .bind(userId)
    .first<{ memories: number; deleted_files: number }>();
  const r = await db.batch(memoryDataDeletes(db, userId));
  return { memories: c?.memories ?? 0, deletedFiles: c?.deleted_files ?? 0, versions: (r[2]?.meta.changes ?? 0) + (r[3]?.meta.changes ?? 0) };
}

/**
 * Delete an account: first revoke its OAuth grants (so no MCP client can keep writing),
 * then delete all D1 rows. If revocation fails, nothing in D1 is touched and the call
 * can be retried.
 */
export async function deleteAccount(db: D1Database, oauth: GrantRevoker, userId: string): Promise<{ grantsRevoked: number }> {
  const grantsRevoked = await revokeAllGrants(oauth, userId);
  await deleteUserData(db, userId);
  return { grantsRevoked };
}

// ---------------------------------------------------------------------------
// Web sessions

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

export interface SessionRow {
  user_id: string;
  method: string;
  created_at: string;
  expires_at: string;
}

/** Create a session; returns the raw id (goes into the signed cookie only). */
export async function createSession(db: D1Database, userId: string, method: Provider, now: Now = systemNow): Promise<{ id: string; expiresAt: Date }> {
  const id = randomToken(32);
  const t = now();
  const expiresAt = new Date(t.getTime() + SESSION_TTL_MS);
  await db
    .prepare(`INSERT INTO web_sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(await sha256Hex(id), userId, method, t.toISOString(), expiresAt.toISOString())
    .run();
  // Opportunistic cleanup of this user's expired sessions.
  await db.prepare(`DELETE FROM web_sessions WHERE user_id = ? AND expires_at <= ?`).bind(userId, t.toISOString()).run();
  return { id, expiresAt };
}

export async function getSession(db: D1Database, id: string, now: Now = systemNow): Promise<SessionRow | null> {
  const row = await db
    .prepare(`SELECT user_id, method, created_at, expires_at FROM web_sessions WHERE id_hash = ?`)
    .bind(await sha256Hex(id))
    .first<SessionRow>();
  if (!row || Date.parse(row.expires_at) <= now().getTime()) return null;
  return row;
}

export async function deleteSession(db: D1Database, id: string): Promise<void> {
  await db.prepare(`DELETE FROM web_sessions WHERE id_hash = ?`).bind(await sha256Hex(id)).run();
}
