import { beforeAll, describe, expect, it } from "vitest";
import {
  createSession,
  deleteAccount,
  deleteSession,
  findIdentity,
  getSession,
  getUser,
  hasAdmin,
  linkIdentity,
  listIdentities,
  purgeHistory,
  resetMemories,
  signInOrSignUp,
} from "../../src/store/accounts";
import { FS_ERROR_STATUS, MemoryFs } from "../../src/store/fs";
import { MemoryStore } from "../../src/store/memories";
import { getPreferences, setPreferences } from "../../src/store/preferences";
import { DEFAULT_QUOTA, getUsage, quotaFromEnv } from "../../src/store/quota";
import { hmacSign, hmacVerify, signToken, verifyToken } from "../../src/web/crypto";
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
    const { id } = await createSession(db, userId, "github", now);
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

describe("open registration (signInOrSignUp)", () => {
  it("an unknown identity creates a user account; the same identity signs in to it again", async () => {
    const now = clock();
    const p = { provider: "google" as const, subject: uniq("g"), email: "new@example.com", display: "new@example.com", name: "New Person" };
    const first = await signInOrSignUp(db, p, { now });
    expect(first.created).toBe(true);
    const u = await getUser(db, first.userId);
    expect(u).toMatchObject({ role: "user", display_name: "New Person", email: "new@example.com" });
    now.advance(1000);
    const again = await signInOrSignUp(db, p, { now });
    expect(again).toEqual({ userId: first.userId, created: false });
    expect((await findIdentity(db, "google", p.subject))?.last_login_at).toBe(now().toISOString());
  });

  it("never links by email: same email, different identity → a separate account", async () => {
    const email = `${uniq("same")}@example.com`;
    const a = await signInOrSignUp(db, { provider: "google", subject: uniq("g"), email });
    const b = await signInOrSignUp(db, { provider: "github", subject: uniq("gh"), display: "someone", email });
    expect(a.userId).not.toBe(b.userId);
    expect((await listIdentities(db, a.userId)).map((i) => i.provider)).toEqual(["google"]);
  });

  it("bootstrap admin: GitHub login matching ADMIN_GITHUB_LOGIN (case-insensitive) while no admin exists, once", async () => {
    // The worker-test database is shared; make sure no admin exists first.
    await db.prepare(`UPDATE users SET role = 'user' WHERE role = 'admin'`).run();
    expect(await hasAdmin(db)).toBe(false);
    const role = async (p: Parameters<typeof signInOrSignUp>[1], login: string | undefined) =>
      (await getUser(db, (await signInOrSignUp(db, p, { adminLogin: login })).userId))?.role;
    expect(await role({ provider: "github", subject: uniq("1"), display: "someone" }, "Cojad")).toBe("user");
    expect(await role({ provider: "google", subject: uniq("2"), display: "Cojad" }, "Cojad")).toBe("user");
    expect(await role({ provider: "github", subject: uniq("3"), display: "cojad" }, undefined)).toBe("user");
    expect(await role({ provider: "github", subject: uniq("3b"), display: "cojad" }, "  ")).toBe("user");
    expect(await hasAdmin(db)).toBe(false);
    expect(await role({ provider: "github", subject: uniq("4"), display: "cOJAD", name: "Cojad" }, "Cojad")).toBe("admin");
    expect(await role({ provider: "github", subject: uniq("5"), display: "Cojad" }, "Cojad")).toBe("user");
  });
});

describe("identity rules", () => {
  it("linking: never merges, one identity per provider per user", async () => {
    const mk = async () => (await signInOrSignUp(db, { provider: "google", subject: uniq("g"), email: "same@example.com" })).userId;
    const u1 = await mk();
    const u2 = await mk();
    const gh = uniq("gh");
    await linkIdentity(db, u1, { provider: "github", subject: gh, display: "u1gh" });
    await linkIdentity(db, u1, { provider: "github", subject: gh, display: "u1gh" }); // idempotent
    await expect(linkIdentity(db, u2, { provider: "github", subject: gh })).rejects.toMatchObject({ code: "identity_taken" });
    await expect(linkIdentity(db, u1, { provider: "github", subject: uniq("gh2") })).rejects.toMatchObject({ code: "provider_already_linked" });
    expect((await listIdentities(db, u1)).map((i) => i.provider).sort()).toEqual(["github", "google"]);
    expect((await listIdentities(db, u2)).map((i) => i.provider)).toEqual(["google"]);
    // the linked identity now signs in to u1
    expect((await signInOrSignUp(db, { provider: "github", subject: gh })).userId).toBe(u1);
  });
});

// ---------------------------------------------------------------------------
// Account deletion, purge history, reset memories

function memoryFile(name: string, body = `Body of ${name}.`): string {
  return `---\nname: ${name}\ndescription: Description of ${name}\nmetadata:\n  type: user\n---\n\n${body}\n`;
}

/** A user with live, updated (versioned), forgotten memories, a folder, preferences, a session. */
async function populatedUser() {
  const { userId } = await signInOrSignUp(db, { provider: "github", subject: uniq("gh"), display: uniq("login") });
  await linkIdentity(db, userId, { provider: "google", subject: uniq("g"), email: "x@example.com" });
  const fs = new MemoryFs(db, userId);
  await fs.writeFile("global/keep.md", memoryFile("keep", "first"), { create: true, overwrite: true });
  await fs.writeFile("global/keep.md", memoryFile("keep", "second"), { create: true, overwrite: true });
  await fs.writeFile("projects/demo-repo/other.md", memoryFile("other"), { create: true, overwrite: true });
  await fs.writeFile("projects/demo-repo/gone.md", memoryFile("gone"), { create: true, overwrite: true });
  await fs.delete("projects/demo-repo/gone.md", { recursive: false });
  await fs.createDirectory("projects/empty-folder");
  await setPreferences(db, userId, { mode: "mcp_only" });
  const { id: sessionId } = await createSession(db, userId, "github");
  return { userId, fs, sessionId };
}

const TABLES: [string, string][] = [
  ["users", "id"],
  ["identities", "user_id"],
  ["web_sessions", "user_id"],
  ["preferences", "user_id"],
  ["files", "user_id"],
  ["file_versions", "user_id"],
  ["memory_index", "user_id"],
  ["directories", "user_id"],
];

async function rowCounts(userId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [t, col] of TABLES) {
    out[t] = (await db.prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE ${col} = ?`).bind(userId).first<{ c: number }>())!.c;
  }
  return out;
}

async function ftsRows(userId: string): Promise<number> {
  // memory_fts rows of a user are found through memory_index; count FTS hits of their names instead.
  const r = await db.prepare(`SELECT COUNT(*) AS c FROM memory_fts WHERE name IN ('keep', 'other', 'gone') AND rowid IN (SELECT id FROM memory_index WHERE user_id = ?)`).bind(userId).first<{ c: number }>();
  return r!.c;
}

async function ftsTotal(): Promise<number> {
  return (await db.prepare(`SELECT COUNT(*) AS c FROM memory_fts`).first<{ c: number }>())!.c;
}

/** In-memory stand-in for workers-oauth-provider's grant listing / revocation (KV). */
function fakeGrants(grants: Record<string, string[]>) {
  const revoked: string[] = [];
  return {
    revoked,
    grants,
    async listUserGrants(userId: string, options?: { limit?: number; cursor?: string }) {
      const all = grants[userId] ?? [];
      const start = options?.cursor ? Number(options.cursor) : 0;
      const limit = Math.min(options?.limit ?? 1000, 2); // small pages to exercise the cursor
      const items = all.slice(start, start + limit).map((id) => ({ id, clientId: "c", userId, scope: ["memory"], metadata: {}, createdAt: 0 }));
      return { items, ...(start + limit < all.length ? { cursor: String(start + limit) } : {}) } as never;
    },
    async revokeGrant(grantId: string, userId: string) {
      revoked.push(`${userId}:${grantId}`);
      grants[userId] = (grants[userId] ?? []).filter((g) => g !== grantId);
    },
  };
}

describe("account deletion", () => {
  it("deletes every row of the user (and only that user), revokes all grants", async () => {
    const victim = await populatedUser();
    const other = await populatedUser();
    const before = await rowCounts(other.userId);
    const ftsBefore = await ftsTotal();
    expect(await ftsRows(victim.userId)).toBe(2);
    const oauth = fakeGrants({ [victim.userId]: ["g1", "g2", "g3", "g4", "g5"], [other.userId]: ["o1"] });

    const res = await deleteAccount(db, oauth, victim.userId);
    expect(res.grantsRevoked).toBe(5);
    expect(oauth.revoked.sort()).toEqual(["g1", "g2", "g3", "g4", "g5"].map((g) => `${victim.userId}:${g}`));
    expect(oauth.grants[other.userId]).toEqual(["o1"]);

    expect(Object.values(await rowCounts(victim.userId)).every((n) => n === 0)).toBe(true);
    expect(await ftsTotal()).toBe(ftsBefore - 2);
    expect(await getSession(db, victim.sessionId)).toBeNull();
    expect(await getUser(db, victim.userId)).toBeNull();

    // the other user is untouched
    expect(await rowCounts(other.userId)).toEqual(before);
    expect(await ftsRows(other.userId)).toBe(2);
    expect(await getSession(db, other.sessionId)).not.toBeNull();
    expect((await other.fs.readFile("global/keep.md")).content).toContain("second");
  });

  it("revokes grants before touching D1: a failing revocation deletes nothing", async () => {
    const u = await populatedUser();
    const before = await rowCounts(u.userId);
    const oauth = {
      async listUserGrants() {
        return { items: [{ id: "x" }] } as never;
      },
      async revokeGrant() {
        throw new Error("KV down");
      },
    };
    await expect(deleteAccount(db, oauth, u.userId)).rejects.toThrow(/KV down/);
    expect(await rowCounts(u.userId)).toEqual(before);
  });

  it("the only admin can delete their account; bootstrap works again afterwards", async () => {
    await db.prepare(`UPDATE users SET role = 'user' WHERE role = 'admin'`).run();
    const sub = uniq("adm");
    const { userId } = await signInOrSignUp(db, { provider: "github", subject: sub, display: "TheAdmin" }, { adminLogin: "theadmin" });
    expect((await getUser(db, userId))?.role).toBe("admin");
    await deleteAccount(db, fakeGrants({}), userId);
    expect(await hasAdmin(db)).toBe(false);
    const again = await signInOrSignUp(db, { provider: "github", subject: sub, display: "TheAdmin" }, { adminLogin: "theadmin" });
    expect(again.created).toBe(true);
    expect(again.userId).not.toBe(userId);
    expect((await getUser(db, again.userId))?.role).toBe("admin");
  });
});

describe("purge history", () => {
  it("removes versions and soft-deleted files, keeps live files, index and preferences", async () => {
    const u = await populatedUser();
    const other = await populatedUser();
    const otherBefore = await rowCounts(other.userId);
    const live = (await db.prepare(`SELECT path, content, version FROM files WHERE user_id = ? AND deleted_at IS NULL ORDER BY path`).bind(u.userId).all()).results;
    expect((await u.fs.listVersions("global/keep.md")).versions.map((v) => v.version)).toEqual([2, 1]);

    const n = await purgeHistory(db, u.userId);
    expect(n.versions).toBeGreaterThan(0);
    expect(n.deletedFiles).toBe(1);

    const c = await rowCounts(u.userId);
    expect(c.file_versions).toBe(0);
    expect((await db.prepare(`SELECT COUNT(*) AS c FROM files WHERE user_id = ? AND deleted_at IS NOT NULL`).bind(u.userId).first<{ c: number }>())!.c).toBe(0);
    expect((await db.prepare(`SELECT path, content, version FROM files WHERE user_id = ? AND deleted_at IS NULL ORDER BY path`).bind(u.userId).all()).results).toEqual(live);
    expect(c.memory_index).toBe(2);
    expect(await ftsRows(u.userId)).toBe(2);
    expect(c.preferences).toBe(1);
    expect(c.directories).toBe(1);
    // only the current version is left
    expect((await u.fs.listVersions("global/keep.md")).versions.map((v) => [v.version, v.current])).toEqual([[2, true]]);
    await expect(u.fs.restoreVersion("global/keep.md", 1)).rejects.toMatchObject({ code: "not_found" });
    expect((await u.fs.readFile("global/keep.md")).content).toContain("second");
    // a forgotten memory cannot be revived from its old row: writing it again starts at version 1
    const again = await u.fs.writeFile("projects/demo-repo/gone.md", memoryFile("gone"), { create: true, overwrite: false });
    expect(again.version).toBe(1);

    expect(await rowCounts(other.userId)).toEqual(otherBefore);
  });
});

describe("reset memories", () => {
  it("removes all memory data but keeps the account working; other users untouched", async () => {
    const u = await populatedUser();
    const other = await populatedUser();
    const otherBefore = await rowCounts(other.userId);
    const n = await resetMemories(db, u.userId);
    expect(n).toMatchObject({ memories: 2, deletedFiles: 1 });
    expect(n.versions).toBeGreaterThan(0);

    const c = await rowCounts(u.userId);
    expect(c).toMatchObject({ users: 1, identities: 2, web_sessions: 1, preferences: 1, files: 0, file_versions: 0, memory_index: 0, directories: 0 });
    expect(await ftsRows(u.userId)).toBe(0);
    expect(await getSession(db, u.sessionId)).not.toBeNull();
    expect((await getPreferences(db, u.userId)).mode).toBe("mcp_only");
    const store = new MemoryStore(db, u.userId);
    expect(await store.listScopes()).toEqual([]);
    expect(await u.fs.readDirectory("global")).toEqual([]);
    // still usable
    const w = await u.fs.writeFile("global/fresh.md", memoryFile("fresh"), { create: true, overwrite: false });
    expect(w.version).toBe(1);

    expect(await rowCounts(other.userId)).toEqual(otherBefore);
    expect(await ftsRows(other.userId)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Quotas

describe("quotas", () => {
  it("quotaFromEnv: numbers or numeric strings, defaults for missing / invalid values", () => {
    expect(quotaFromEnv({})).toEqual(DEFAULT_QUOTA);
    expect(DEFAULT_QUOTA).toEqual({ maxMemories: 2000, maxBytes: 10 * 1024 * 1024 });
    expect(quotaFromEnv({ MAX_MEMORIES_PER_USER: "10", MAX_TOTAL_BYTES_PER_USER: 2048 })).toEqual({ maxMemories: 10, maxBytes: 2048 });
    expect(quotaFromEnv({ MAX_MEMORIES_PER_USER: "0", MAX_TOTAL_BYTES_PER_USER: "lots" })).toEqual(DEFAULT_QUOTA);
    expect(quotaFromEnv({ MAX_MEMORIES_PER_USER: -1, MAX_TOTAL_BYTES_PER_USER: 1.5 })).toEqual(DEFAULT_QUOTA);
  });

  it("memory count: new memories are refused at the limit, updates still work, forget frees a slot", async () => {
    const userId = (await signInOrSignUp(db, { provider: "github", subject: uniq("q"), display: uniq("q") })).userId;
    const store = new MemoryStore(db, userId, undefined, { maxMemories: 2, maxBytes: 1_000_000 });
    const m = (name: string, body = `Body of ${name}.`) => ({ name, description: `About ${name}`, type: "user" as const, body, related: [] });
    expect((await store.remember("global", m("a"), "chat")).ok).toBe(true);
    expect((await store.remember("proj-x", m("b"), "chat")).ok).toBe(true);
    const third = await store.remember("global", m("c"), "chat");
    expect(third.ok).toBe(false);
    expect(!third.ok && third.errors[0]).toMatchObject({ field: "quota" });
    expect(!third.ok && third.errors[0]!.message).toMatch(/記憶數量上限 \(2 條\)/);
    expect((await store.remember("global", m("a", "Updated body."), "chat")).ok).toBe(true);
    // import goes through the same check
    const imp = await store.importFiles("global", [{ filename: "d.md", content: memoryFile("d") }]);
    expect(imp.results[0]).toMatchObject({ status: "invalid", errors: [{ field: "quota" }] });
    await store.forget("global", "a", "make room");
    expect((await store.remember("global", m("c"), "chat")).ok).toBe(true);
    expect((await getUsage(db, userId)).memories).toBe(2);
  });

  it("total bytes: growing past the limit is refused, shrinking is always allowed; the file API answers 413", async () => {
    const userId = (await signInOrSignUp(db, { provider: "github", subject: uniq("q"), display: uniq("q") })).userId;
    const fs = new MemoryFs(db, userId, undefined, { maxMemories: 100, maxBytes: 600 });
    await fs.writeFile("global/a.md", memoryFile("a", "x".repeat(300)), { create: true, overwrite: true });
    const used = (await getUsage(db, userId)).bytes;
    expect(used).toBeGreaterThan(300);
    expect(used).toBeLessThan(600);
    await expect(fs.writeFile("global/b.md", memoryFile("b", "y".repeat(300)), { create: true, overwrite: true })).rejects.toMatchObject({
      code: "quota",
      message: expect.stringMatching(/儲存容量上限/),
    });
    expect(FS_ERROR_STATUS.quota).toBe(413);
    await expect(fs.writeFile("global/a.md", memoryFile("a", "x".repeat(560)), { create: true, overwrite: true })).rejects.toMatchObject({ code: "quota" });
    await fs.writeFile("global/a.md", memoryFile("a", "short now"), { create: true, overwrite: true });
    expect((await getUsage(db, userId)).bytes).toBeLessThan(used);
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
