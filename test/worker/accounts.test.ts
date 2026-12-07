import { beforeAll, describe, expect, it } from "vitest";
import {
  AccountError,
  THROTTLE_MAX_FAILURES,
  THROTTLE_WINDOW_MS,
  clearLoginFailures,
  createInvite,
  createSession,
  deleteSession,
  findIdentity,
  getSession,
  getUser,
  hasAdmin,
  linkIdentity,
  listIdentities,
  maybeBootstrapAdmin,
  recordLoginFailure,
  setPassword,
  signUpWithInvite,
  throttleWait,
} from "../../src/store/accounts";
import {
  PBKDF2_ITERATIONS,
  hashPassword,
  hmacSign,
  hmacVerify,
  passwordProblem,
  signToken,
  verifyPassword,
  verifyToken,
} from "../../src/web/crypto";
import { safeNext } from "../../src/web/http";
import { decodeJwtPayload, endpoint, validateGoogleClaims } from "../../src/web/upstream";
import type { Env } from "../../src/env";
import { clock, getDb } from "./helpers";

let db: D1Database;
beforeAll(async () => {
  db = await getDb();
});

let n = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${n++}`;
const SECRET = "test-secret-0123456789abcdef0123456789abcdef";

describe("password hashing", () => {
  it("PBKDF2-SHA256 with 100k iterations and a random 16-byte salt", async () => {
    const a = await hashPassword("correct horse battery");
    const b = await hashPassword("correct horse battery");
    expect(a.iterations).toBe(PBKDF2_ITERATIONS);
    expect(PBKDF2_ITERATIONS).toBe(100_000);
    expect(Buffer.from(a.salt, "base64url")).toHaveLength(16);
    expect(Buffer.from(a.hash, "base64url")).toHaveLength(32);
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
    expect(await verifyPassword("correct horse battery", a)).toBe(true);
    expect(await verifyPassword("correct horse batterY", a)).toBe(false);
    expect(await verifyPassword("", a)).toBe(false);
  });

  it("uses the stored iteration count and rejects corrupt or oversized records", async () => {
    const low = await hashPassword("pw-with-low-iterations", 1000);
    expect(await verifyPassword("pw-with-low-iterations", low)).toBe(true);
    expect(await verifyPassword("pw-with-low-iterations", { ...low, iterations: 1001 })).toBe(false);
    expect(await verifyPassword("x", { ...low, iterations: 200_000 })).toBe(false);
    expect(await verifyPassword("x", { ...low, salt: "!!" })).toBe(false);
  });

  it("password policy", () => {
    expect(passwordProblem("short")).toMatch(/至少/);
    expect(passwordProblem("long enough pw")).toBeNull();
    expect(passwordProblem("x".repeat(300))).toMatch(/最多/);
  });
});

describe("signed tokens (session / state cookies)", () => {
  it("round-trips, expires, and is bound to secret and purpose", async () => {
    const now = Date.parse("2026-12-07T10:00:00Z");
    const t = await signToken(SECRET, "session", { sid: "abc" }, 60, now);
    expect(await verifyToken<{ sid: string }>(SECRET, "session", t, now)).toMatchObject({ sid: "abc" });
    expect(await verifyToken(SECRET, "session", t, now + 61_000)).toBeNull();
    expect(await verifyToken(SECRET, "login-state", t, now)).toBeNull();
    expect(await verifyToken(SECRET + "x", "session", t, now)).toBeNull();
    const [body, sig] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ sid: "other", exp: 9e9 })).toString("base64url");
    expect(await verifyToken(SECRET, "session", `${forged}.${sig}`, now)).toBeNull();
    expect(await verifyToken(SECRET, "session", `${body}.${sig}x`, now)).toBeNull();
    expect(await verifyToken(SECRET, "session", "garbage", now)).toBeNull();
    expect(await verifyToken(SECRET, "session", null, now)).toBeNull();
  });

  it("hmac sign/verify", async () => {
    const s = await hmacSign(SECRET, "csrf", "cookie-value");
    expect(await hmacVerify(SECRET, "csrf", "cookie-value", s)).toBe(true);
    expect(await hmacVerify(SECRET, "csrf", "cookie-valuf", s)).toBe(false);
    expect(await hmacVerify(SECRET, "session", "cookie-value", s)).toBe(false);
    expect(await hmacVerify(SECRET, "csrf", "cookie-value", "not base64!")).toBe(false);
  });

  it("safeNext only accepts same-site paths", () => {
    expect(safeNext("/authorize?x=1")).toBe("/authorize?x=1");
    expect(safeNext("https://evil.example.com")).toBe("/account");
    expect(safeNext("//evil.example.com")).toBe("/account");
    expect(safeNext("/\\evil.example.com")).toBe("/account");
    expect(safeNext("/a\nb")).toBe("/account");
    expect(safeNext(null)).toBe("/account");
  });
});

describe("web sessions", () => {
  it("create / get / expire / delete; only the hash is stored", async () => {
    const now = clock();
    const userId = uniq("sess");
    await db.prepare(`INSERT INTO users (id, role, created_at) VALUES (?, 'user', ?)`).bind(userId, now().toISOString()).run();
    const { id } = await createSession(db, userId, "password", now);
    expect((await getSession(db, id, now))?.user_id).toBe(userId);
    const raw = await db.prepare(`SELECT COUNT(*) AS c FROM web_sessions WHERE id_hash = ?`).bind(id).first<{ c: number }>();
    expect(raw?.c).toBe(0);
    now.advance(31 * 864e5);
    expect(await getSession(db, id, now)).toBeNull();
    now.set("2026-12-07T10:00:00.000Z");
    await deleteSession(db, id);
    expect(await getSession(db, id, now)).toBeNull();
  });
});

describe("login throttle", () => {
  it(`blocks after ${THROTTLE_MAX_FAILURES} failures per email+IP for 15 minutes`, async () => {
    const now = clock();
    const email = `${uniq("t")}@example.com`;
    for (let i = 0; i < THROTTLE_MAX_FAILURES - 1; i++) await recordLoginFailure(db, email, "1.1.1.1", now);
    expect(await throttleWait(db, email, "1.1.1.1", now)).toBe(0);
    await recordLoginFailure(db, email, "1.1.1.1", now);
    const wait = await throttleWait(db, email, "1.1.1.1", now);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(THROTTLE_WINDOW_MS);
    // other IP / other email unaffected
    expect(await throttleWait(db, email, "2.2.2.2", now)).toBe(0);
    expect(await throttleWait(db, `x${email}`, "1.1.1.1", now)).toBe(0);
    now.advance(THROTTLE_WINDOW_MS);
    expect(await throttleWait(db, email, "1.1.1.1", now)).toBe(0);
    // a failure after the window starts a new window
    await recordLoginFailure(db, email, "1.1.1.1", now);
    expect(await throttleWait(db, email, "1.1.1.1", now)).toBe(0);
  });

  it("success clears the counter", async () => {
    const now = clock();
    const email = `${uniq("c")}@example.com`;
    for (let i = 0; i < THROTTLE_MAX_FAILURES; i++) await recordLoginFailure(db, email, "ip", now);
    expect(await throttleWait(db, email, "ip", now)).toBeGreaterThan(0);
    await clearLoginFailures(db, email, "ip");
    expect(await throttleWait(db, email, "ip", now)).toBe(0);
  });
});

describe("invites and sign-up", () => {
  it("an invite creates exactly one account and stores only a hash", async () => {
    const now = clock();
    const { code, expiresAt } = await createInvite(db, "admin-x", now);
    expect(Date.parse(expiresAt) - now().getTime()).toBe(7 * 864e5);
    const stored = await db.prepare(`SELECT COUNT(*) AS c FROM invites WHERE code_hash = ?`).bind(code).first<{ c: number }>();
    expect(stored?.c).toBe(0);
    const email = `${uniq("inv")}@example.com`;
    const userId = await signUpWithInvite(db, code, { provider: "password", subject: email, email }, { password: "long enough pw", now });
    expect((await getUser(db, userId))?.role).toBe("user");
    const ident = await findIdentity(db, "password", email);
    expect(ident?.user_id).toBe(userId);
    expect(await verifyPassword("long enough pw", { hash: ident!.password_hash!, salt: ident!.salt!, iterations: ident!.iterations! })).toBe(true);
    const inv = await db.prepare(`SELECT used_by FROM invites WHERE created_by = 'admin-x' ORDER BY created_at DESC LIMIT 1`).first<{ used_by: string }>();
    expect(inv?.used_by).toBe(userId);
    await expect(signUpWithInvite(db, code, { provider: "github", subject: uniq("gh") }, { now })).rejects.toMatchObject({ code: "invite_invalid" });
  });

  it("expired and unknown invites are rejected", async () => {
    const now = clock();
    const { code } = await createInvite(db, "admin-y", now);
    now.advance(7 * 864e5 + 1);
    await expect(signUpWithInvite(db, code, { provider: "github", subject: uniq("gh") }, { now })).rejects.toBeInstanceOf(AccountError);
    await expect(signUpWithInvite(db, "nope", { provider: "github", subject: uniq("gh") }, { now })).rejects.toMatchObject({ code: "invite_invalid" });
  });

  it("an existing identity cannot sign up again, and the invite is not consumed", async () => {
    const now = clock();
    const a = await createInvite(db, "admin-z", now);
    const sub = uniq("dup");
    await signUpWithInvite(db, a.code, { provider: "google", subject: sub, email: "d@example.com" }, { now });
    const b = await createInvite(db, "admin-z", now);
    await expect(signUpWithInvite(db, b.code, { provider: "google", subject: sub }, { now })).rejects.toMatchObject({ code: "identity_taken" });
    // b still usable
    await signUpWithInvite(db, b.code, { provider: "google", subject: uniq("other") }, { now });
  });
});

describe("identity rules", () => {
  it("bootstrap admin: GitHub login matching (case-insensitive) while no admin exists, once", async () => {
    // The worker-test database is shared; make sure no admin exists first.
    await db.prepare(`UPDATE users SET role = 'user' WHERE role = 'admin'`).run();
    expect(await hasAdmin(db)).toBe(false);
    expect(await maybeBootstrapAdmin(db, { provider: "github", subject: uniq("1"), display: "someone" }, "Cojad")).toBeNull();
    expect(await maybeBootstrapAdmin(db, { provider: "google", subject: uniq("2"), display: "Cojad" }, "Cojad")).toBeNull();
    expect(await maybeBootstrapAdmin(db, { provider: "github", subject: uniq("3"), display: "cojad" }, undefined)).toBeNull();
    const id = await maybeBootstrapAdmin(db, { provider: "github", subject: uniq("4"), display: "cOJAD", name: "Cojad" }, "Cojad");
    expect(id).toBeTruthy();
    expect((await getUser(db, id!))?.role).toBe("admin");
    expect(await maybeBootstrapAdmin(db, { provider: "github", subject: uniq("5"), display: "Cojad" }, "Cojad")).toBeNull();
  });

  it("linking: never merges, one identity per provider per user", async () => {
    const now = clock();
    const mk = async () => signUpWithInvite(db, (await createInvite(db, "a", now)).code, { provider: "google", subject: uniq("g"), email: "same@example.com" }, { now });
    const u1 = await mk();
    const u2 = await mk();
    const gh = uniq("gh");
    await linkIdentity(db, u1, { provider: "github", subject: gh, display: "u1gh" });
    await linkIdentity(db, u1, { provider: "github", subject: gh, display: "u1gh" }); // idempotent
    await expect(linkIdentity(db, u2, { provider: "github", subject: gh })).rejects.toMatchObject({ code: "identity_taken" });
    await expect(linkIdentity(db, u1, { provider: "github", subject: uniq("gh2") })).rejects.toMatchObject({ code: "provider_already_linked" });
    expect((await listIdentities(db, u1)).map((i) => i.provider).sort()).toEqual(["github", "google"]);
    expect((await listIdentities(db, u2)).map((i) => i.provider)).toEqual(["google"]);
  });

  it("setPassword creates a password identity once, then changes it; email must be free", async () => {
    const now = clock();
    const u = await signUpWithInvite(db, (await createInvite(db, "a", now)).code, { provider: "github", subject: uniq("gh") }, { now });
    const email = `${uniq("pw")}@example.com`;
    await setPassword(db, u, "first password", email);
    let ident = await findIdentity(db, "password", email);
    expect(ident?.user_id).toBe(u);
    await setPassword(db, u, "second password", null);
    ident = await findIdentity(db, "password", email);
    expect(await verifyPassword("second password", { hash: ident!.password_hash!, salt: ident!.salt!, iterations: ident!.iterations! })).toBe(true);
    const v = await signUpWithInvite(db, (await createInvite(db, "a", now)).code, { provider: "github", subject: uniq("gh") }, { now });
    await expect(setPassword(db, v, "third password", email)).rejects.toMatchObject({ code: "email_taken" });
  });
});

describe("upstream providers", () => {
  const base = { GITHUB_CLIENT_ID: "id", GOOGLE_CLIENT_ID: "gid" } as unknown as Env;

  it("endpoint overrides are honoured only for loopback hosts", () => {
    expect(endpoint({ ...base, GITHUB_TOKEN_URL: "http://127.0.0.1:9/gh/token" }, "GITHUB_TOKEN_URL")).toBe("http://127.0.0.1:9/gh/token");
    expect(endpoint({ ...base, GITHUB_TOKEN_URL: "https://evil.example.com/token" }, "GITHUB_TOKEN_URL")).toBe("https://github.com/login/oauth/access_token");
    expect(endpoint(base, "GOOGLE_TOKEN_URL")).toBe("https://oauth2.googleapis.com/token");
  });

  it("validates Google ID token claims", () => {
    const now = Date.parse("2026-12-07T10:00:00Z");
    const ok = { iss: "https://accounts.google.com", aud: "gid", sub: "123", email: "a@example.com", email_verified: true, exp: now / 1000 + 60, iat: now / 1000, nonce: "n" };
    expect(validateGoogleClaims(ok, { clientId: "gid", nonce: "n" }, now)).toMatchObject({ provider: "google", subject: "123", email: "a@example.com" });
    const bad = (over: object) => () => validateGoogleClaims({ ...ok, ...over }, { clientId: "gid", nonce: "n" }, now);
    expect(bad({ iss: "https://evil.example.com" })).toThrow(/issuer/);
    expect(bad({ aud: "other" })).toThrow(/audience/);
    expect(bad({ exp: now / 1000 - 3600 })).toThrow(/expired/);
    expect(bad({ nonce: "x" })).toThrow(/nonce/);
    expect(bad({ email_verified: false })).toThrow(/驗證/);
    expect(bad({ sub: "" })).toThrow(/subject/);
    const jwt = `x.${Buffer.from(JSON.stringify(ok)).toString("base64url")}.y`;
    expect(decodeJwtPayload(jwt)).toMatchObject({ sub: "123" });
    expect(() => decodeJwtPayload("nope")).toThrow();
  });
});
