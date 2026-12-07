/**
 * Accounts: users, login identities, invites, password-login throttling and web
 * sessions (migration 0002). All rules about who may get an account live here:
 *
 * - An identity (provider + subject) belongs to exactly one user; a user has at most
 *   one identity per provider.
 * - Accounts are never linked by email. A new identity creates a new account (with
 *   an invite, or as bootstrap admin) or is linked explicitly from a signed-in session.
 * - The first GitHub sign-in whose login equals ADMIN_GITHUB_LOGIN (case-insensitive)
 *   becomes the admin, but only while no admin exists.
 */
import { hashPassword, randomToken, sha256Hex, type PasswordHash } from "../web/crypto";

export type Provider = "password" | "github" | "google";
export const PROVIDERS: readonly Provider[] = ["password", "github", "google"];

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
  password_hash: string | null;
  salt: string | null;
  iterations: number | null;
  created_at: string;
  last_login_at: string | null;
}

/** What an external provider (or the password form) tells us about the person. */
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
    readonly code:
      | "invite_invalid"
      | "identity_taken"
      | "provider_already_linked"
      | "email_taken"
      | "not_found",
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

function identityInsert(db: D1Database, userId: string, p: ExternalProfile, pw: PasswordHash | null, at: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO identities (user_id, provider, provider_subject, email, display, password_hash, salt, iterations, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(userId, p.provider, p.subject, p.email ?? null, p.display ?? null, pw?.hash ?? null, pw?.salt ?? null, pw?.iterations ?? null, at);
}

function isUniqueViolation(e: unknown): boolean {
  return /UNIQUE constraint failed/i.test(String((e as Error)?.message ?? e));
}

/**
 * Create a user with a first identity. Must be called only after the caller decided
 * the person may sign up (valid invite claimed, or bootstrap admin).
 */
async function createUserWithIdentity(
  db: D1Database,
  p: ExternalProfile,
  role: "admin" | "user",
  pw: PasswordHash | null,
  now: Now,
): Promise<string> {
  const userId = crypto.randomUUID();
  const at = now().toISOString();
  try {
    await db.batch([
      db
        .prepare(`INSERT INTO users (id, display_name, email, role, created_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(userId, p.name ?? p.display ?? p.email ?? null, p.email ?? null, role, at),
      identityInsert(db, userId, p, pw, at),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) throw new AccountError("identity_taken", "這個登入方式已經屬於另一個帳號。");
    throw e;
  }
  return userId;
}

/**
 * Bootstrap rule: a GitHub identity whose login equals `adminLogin` (case-insensitive)
 * becomes the admin, if no admin exists yet. Returns the new user id, or null if the
 * rule does not apply (the caller then asks for an invite code).
 */
export async function maybeBootstrapAdmin(db: D1Database, p: ExternalProfile, adminLogin: string | undefined, now: Now = systemNow): Promise<string | null> {
  if (p.provider !== "github" || !adminLogin || !p.display) return null;
  if (p.display.toLowerCase() !== adminLogin.trim().toLowerCase()) return null;
  if (await hasAdmin(db)) return null;
  return createUserWithIdentity(db, p, "admin", null, now);
}

/**
 * Sign up with an invite code: the invite is claimed atomically first, then the
 * account is created; if creation fails the invite is released again.
 */
export async function signUpWithInvite(
  db: D1Database,
  code: string,
  p: ExternalProfile,
  opts: { password?: string; now?: Now } = {},
): Promise<string> {
  const now = opts.now ?? systemNow;
  if (p.provider === "password") {
    // A password identity's subject is the email; refuse a second account with it.
    if (await findIdentity(db, "password", p.subject)) throw new AccountError("email_taken", "這個 email 已經註冊過。");
  } else if (await findIdentity(db, p.provider, p.subject)) {
    throw new AccountError("identity_taken", "這個登入方式已經屬於另一個帳號。");
  }
  const pw = opts.password !== undefined ? await hashPassword(opts.password) : null;
  const claimId = `pending:${crypto.randomUUID()}`;
  const claimed = await claimInvite(db, code, claimId, now);
  if (!claimed) throw new AccountError("invite_invalid", "邀請碼無效、已使用或已過期。");
  try {
    const userId = await createUserWithIdentity(db, p, "user", pw, now);
    await db.prepare(`UPDATE invites SET used_by = ? WHERE code_hash = ? AND used_by = ?`).bind(userId, claimed, claimId).run();
    return userId;
  } catch (e) {
    await db.prepare(`UPDATE invites SET used_by = NULL, used_at = NULL WHERE code_hash = ? AND used_by = ?`).bind(claimed, claimId).run();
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
    await identityInsert(db, userId, p, null, now().toISOString()).run();
  } catch (e) {
    if (isUniqueViolation(e)) throw new AccountError("identity_taken", "這個登入方式已經綁定到另一個帳號。");
    throw e;
  }
}

/**
 * Set (or change) the password of a signed-in user. If the user has no password
 * identity yet, one is created with `email` as its login.
 */
export async function setPassword(db: D1Database, userId: string, password: string, email: string | null, now: Now = systemNow): Promise<void> {
  const pw = await hashPassword(password);
  const current = await db.prepare(`SELECT id FROM identities WHERE user_id = ? AND provider = 'password'`).bind(userId).first<{ id: number }>();
  if (current) {
    await db
      .prepare(`UPDATE identities SET password_hash = ?, salt = ?, iterations = ? WHERE id = ?`)
      .bind(pw.hash, pw.salt, pw.iterations, current.id)
      .run();
    return;
  }
  if (!email) throw new AccountError("not_found", "需要 email 才能設定密碼登入。");
  const taken = await findIdentity(db, "password", email);
  if (taken) throw new AccountError("email_taken", "這個 email 已經被另一個帳號用於密碼登入。");
  try {
    await identityInsert(db, userId, { provider: "password", subject: email, email }, pw, now().toISOString()).run();
  } catch (e) {
    if (isUniqueViolation(e)) throw new AccountError("email_taken", "這個 email 已經被另一個帳號用於密碼登入。");
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Invites

export const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

export async function createInvite(db: D1Database, createdBy: string, now: Now = systemNow): Promise<{ code: string; expiresAt: string }> {
  const code = randomToken(16);
  const t = now();
  const expiresAt = new Date(t.getTime() + INVITE_TTL_MS).toISOString();
  await db
    .prepare(`INSERT INTO invites (code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)`)
    .bind(await sha256Hex(code.trim()), createdBy, t.toISOString(), expiresAt)
    .run();
  return { code, expiresAt };
}

/** Atomically mark an unused, unexpired invite as used. Returns its hash, or null. */
async function claimInvite(db: D1Database, code: string, usedBy: string, now: Now): Promise<string | null> {
  const hash = await sha256Hex(code.trim());
  const at = now().toISOString();
  const r = await db
    .prepare(`UPDATE invites SET used_by = ?, used_at = ? WHERE code_hash = ? AND used_by IS NULL AND expires_at > ?`)
    .bind(usedBy, at, hash, at)
    .run();
  return r.meta.changes === 1 ? hash : null;
}

export interface InviteSummary {
  created_at: string;
  expires_at: string;
  used_by: string | null;
  used_at: string | null;
}

export async function listInvites(db: D1Database): Promise<InviteSummary[]> {
  const r = await db.prepare(`SELECT created_at, expires_at, used_by, used_at FROM invites ORDER BY created_at DESC LIMIT 50`).all<InviteSummary>();
  return r.results;
}

// ---------------------------------------------------------------------------
// Password-login throttle (per email + IP)

export const THROTTLE_MAX_FAILURES = 5;
export const THROTTLE_WINDOW_MS = 15 * 60 * 1000;

async function throttleKey(email: string, ip: string): Promise<string> {
  return sha256Hex(`${email}|${ip}`);
}

/** Milliseconds until the next attempt is allowed (0 = allowed now). */
export async function throttleWait(db: D1Database, email: string, ip: string, now: Now = systemNow): Promise<number> {
  const row = await db
    .prepare(`SELECT failures, window_start FROM login_throttle WHERE key = ?`)
    .bind(await throttleKey(email, ip))
    .first<{ failures: number; window_start: string }>();
  if (!row) return 0;
  const end = Date.parse(row.window_start) + THROTTLE_WINDOW_MS;
  const t = now().getTime();
  if (t >= end || row.failures < THROTTLE_MAX_FAILURES) return 0;
  return end - t;
}

export async function recordLoginFailure(db: D1Database, email: string, ip: string, now: Now = systemNow): Promise<void> {
  const t = now();
  const windowFloor = new Date(t.getTime() - THROTTLE_WINDOW_MS).toISOString();
  await db
    .prepare(
      `INSERT INTO login_throttle (key, failures, window_start) VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET
         failures     = CASE WHEN window_start <= ?3 THEN 1 ELSE failures + 1 END,
         window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END`,
    )
    .bind(await throttleKey(email, ip), t.toISOString(), windowFloor)
    .run();
}

export async function clearLoginFailures(db: D1Database, email: string, ip: string): Promise<void> {
  await db.prepare(`DELETE FROM login_throttle WHERE key = ?`).bind(await throttleKey(email, ip)).run();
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
