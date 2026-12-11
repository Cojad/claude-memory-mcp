/** Cookies, web session, CSRF and small response helpers. */
import type { Env } from "../env";
import { SESSION_TTL_MS, createSession, deleteSession, getSession, getUser, type Provider, type UserRow } from "../store/accounts";
import { hmacSign, hmacVerify, randomToken, signToken, timingSafeEqualStr, verifyToken } from "./crypto";
import { page, securityHeaders, type Raw } from "./html";

export const SESSION_COOKIE = "__Host-session";
export const CSRF_COOKIE = "__Host-csrf";
export const LOGIN_STATE_COOKIE = "__Host-login-state";
export const SIGNUP_COOKIE = "__Host-signup";

export class ConfigError extends Error {}

export function sessionSecret(env: Env): string {
  const s = env.SESSION_SECRET;
  if (!s || s.length < 32) throw new ConfigError("SESSION_SECRET is not set (needs at least 32 characters)");
  return s;
}

/** Public origin of the service = origin of the canonical MCP resource URL. */
export function publicOrigin(env: Env): string {
  return new URL(env.MCP_RESOURCE).origin;
}

export function parseCookies(request: Request): Map<string, string> {
  const m = new Map<string, string>();
  const h = request.headers.get("Cookie");
  if (!h) return m;
  for (const part of h.split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    if (!m.has(k)) m.set(k, part.slice(i + 1).trim());
  }
  return m;
}

/** `__Host-` cookie: Secure, Path=/, no Domain; HttpOnly; SameSite=Lax. */
export function setCookie(h: Headers, name: string, value: string, maxAgeSeconds: number): void {
  h.append("Set-Cookie", `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}; HttpOnly; Secure; SameSite=Lax`);
}
export function clearCookie(h: Headers, name: string): void {
  h.append("Set-Cookie", `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
}

export function isHttps(request: Request): boolean {
  return new URL(request.url).protocol === "https:";
}

export function htmlResponse(request: Request, title: string, body: Raw, opts: { status?: number; headers?: Headers; wide?: boolean; index?: boolean } = {}): Response {
  const h = securityHeaders(opts.headers ?? new Headers(), isHttps(request));
  return new Response(page(title, body, { wide: opts.wide, index: opts.index }), { status: opts.status ?? 200, headers: h });
}

export function redirect(location: string, headers: Headers = new Headers(), status = 302): Response {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(null, { status, headers });
}

/** Only same-site relative paths are accepted as post-login destinations. */
export function safeNext(v: unknown, fallback = "/account"): string {
  if (typeof v !== "string" || v.length === 0 || v.length > 4096) return fallback;
  if (!v.startsWith("/") || v.startsWith("//") || v.startsWith("/\\") || /[\u0000-\u001f]/.test(v)) return fallback;
  return v;
}

export function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? request.headers.get("X-Real-IP") ?? "unknown";
}

// ---------------------------------------------------------------------------
// Session

export interface CurrentSession {
  id: string;
  user: UserRow;
  method: string;
}

export async function currentSession(request: Request, env: Env): Promise<CurrentSession | null> {
  const raw = parseCookies(request).get(SESSION_COOKIE);
  const payload = await verifyToken<{ sid: string }>(sessionSecret(env), "session", raw);
  if (!payload || typeof payload.sid !== "string") return null;
  const row = await getSession(env.DB, payload.sid);
  if (!row) return null;
  const user = await getUser(env.DB, row.user_id);
  if (!user) return null;
  return { id: payload.sid, user, method: row.method };
}

export async function startSession(env: Env, h: Headers, userId: string, method: Provider): Promise<void> {
  const { id } = await createSession(env.DB, userId, method);
  const ttl = SESSION_TTL_MS / 1000;
  setCookie(h, SESSION_COOKIE, await signToken(sessionSecret(env), "session", { sid: id }, ttl), ttl);
}

export async function endSession(request: Request, env: Env, h: Headers): Promise<void> {
  const s = await currentSession(request, env);
  if (s) await deleteSession(env.DB, s.id);
  clearCookie(h, SESSION_COOKIE);
}

// ---------------------------------------------------------------------------
// CSRF: signed double-submit. The cookie holds a random value; forms carry
// HMAC(cookie). A cross-site attacker can neither read the cookie nor compute the HMAC.

export async function csrfToken(request: Request, env: Env, h: Headers): Promise<string> {
  let v = parseCookies(request).get(CSRF_COOKIE);
  if (!v || !/^[A-Za-z0-9_-]{32,}$/.test(v)) {
    v = randomToken(32);
    setCookie(h, CSRF_COOKIE, v, 7 * 24 * 3600);
  }
  return hmacSign(sessionSecret(env), "csrf", v);
}

export async function checkCsrf(request: Request, env: Env, form: FormData): Promise<boolean> {
  const origin = request.headers.get("Origin");
  if (origin && origin !== "null" && origin !== new URL(request.url).origin && origin !== publicOrigin(env)) return false;
  const cookie = parseCookies(request).get(CSRF_COOKIE);
  const token = form.get("csrf");
  if (!cookie || typeof token !== "string") return false;
  return hmacVerify(sessionSecret(env), "csrf", cookie, token);
}

export { timingSafeEqualStr };
