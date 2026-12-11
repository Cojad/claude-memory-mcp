// HTTP tests of the editor's account / mode / info endpoints (src/web/api.ts):
// /api/preferences, /api/me, /api/fs/info, /api/logout.
import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { serializeMemory } from "../../src/memory/format";
import type { Memory } from "../../src/memory/types";
import { linkIdentity } from "../../src/store/accounts";
import { MemoryFs } from "../../src/store/fs";
import { getPreferences } from "../../src/store/preferences";
import { ensureUser } from "../../src/store/users";
import { handleApi } from "../../src/web/api";
import { currentSession, startSession } from "../../src/web/http";
import { getDb, newUser } from "./helpers";

let db: D1Database;
beforeAll(async () => {
  db = await getDb();
});

const ORIGIN = "https://memory.example.com";
const SECRET = "worker-test-session-secret-0123456789abcdef";
const X = { "X-Requested-With": "memory-editor" };

function file(name: string, over: Partial<Memory> = {}): string {
  return serializeMemory({ name, description: `Description of ${name}`, type: "feedback", body: `Body of ${name}.`, why: "because", howToApply: "always", related: [], ...over });
}

async function session(userId: string, vars: Record<string, unknown> = {}) {
  const env = { DB: db, SESSION_SECRET: SECRET, MCP_RESOURCE: `${ORIGIN}/mcp`, ...vars } as unknown as Env;
  const h = new Headers();
  await startSession(env, h, userId, "github");
  const cookie = (h.get("Set-Cookie") ?? "").split(";")[0]!;
  const call = (method: string, path: string, init: { body?: unknown; headers?: Record<string, string>; cookie?: boolean } = {}) => {
    const url = new URL(path, ORIGIN);
    const headers: Record<string, string> = { ...(init.cookie === false ? {} : { Cookie: cookie }), ...(init.headers ?? {}) };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    return handleApi(new Request(url, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }), env, url.pathname, method);
  };
  return { env, call, cookie };
}

interface Prefs {
  mode: string;
  overrides: { scope: string; mode: string }[];
  scopes: string[];
}

describe("/api/preferences", () => {
  it("GET returns defaults, scopes with memories, and needs a session", async () => {
    const userId = await newUser(db, "prefs");
    const { call } = await session(userId);
    await new MemoryFs(db, userId).writeFile("projects/demo-repo/a.md", file("a", { type: "project" }), { create: true, overwrite: true });
    const r = await call("GET", "/api/preferences");
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(await r.json()).toMatchObject({ mode: "split", overrides: [], scopes: ["demo-repo"] });
    expect((await call("GET", "/api/preferences", { cookie: false })).status).toBe(401);
    expect((await call("PUT", "/api/preferences", { body: { mode: "mcp_only" }, headers: X, cookie: false })).status).toBe(401);
  });

  it("PUT sets the global mode, adds / changes / removes overrides", async () => {
    const userId = await newUser(db, "prefs");
    const { call } = await session(userId);
    let r = await call("PUT", "/api/preferences", { body: { mode: "mcp_only" }, headers: X });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Prefs).mode).toBe("mcp_only");
    expect((await getPreferences(db, userId)).mode).toBe("mcp_only");

    r = await call("PUT", "/api/preferences", { body: { scope: "Demo-Repo", scopeMode: "local_first" }, headers: X });
    let p = (await r.json()) as Prefs;
    expect(p.overrides).toEqual([{ scope: "demo-repo", mode: "local_first" }]);
    expect(p.scopes).toContain("demo-repo");
    expect((await getPreferences(db, userId)).scopeOverrides).toEqual({ "demo-repo": "local_first" });

    r = await call("PUT", "/api/preferences", { body: { scope: "demo-repo", scopeMode: "split" }, headers: X });
    expect(((await r.json()) as Prefs).overrides).toEqual([{ scope: "demo-repo", mode: "split" }]);
    r = await call("PUT", "/api/preferences", { body: { scope: "other", scopeMode: "inherit" }, headers: X });
    expect(((await r.json()) as Prefs).overrides).toEqual([{ scope: "demo-repo", mode: "split" }]);
    r = await call("PUT", "/api/preferences", { body: { scope: "demo-repo", remove: true }, headers: X });
    p = (await r.json()) as Prefs;
    expect(p.overrides).toEqual([]);
    expect(p.mode).toBe("mcp_only");
    expect(((await (await call("GET", "/api/preferences")).json()) as Prefs).overrides).toEqual([]);
  });

  it("validation: invalid mode / scope → 422, malformed → 400", async () => {
    const userId = await newUser(db, "prefs");
    const { call } = await session(userId);
    const put = (body: unknown) => call("PUT", "/api/preferences", { body, headers: X });
    expect((await put({ mode: "everything" })).status).toBe(422);
    expect((await put({ mode: "inherit" })).status).toBe(422);
    expect((await put({ scope: "demo", scopeMode: "nope" })).status).toBe(422);
    expect((await put({ scope: "demo" })).status).toBe(422);
    expect((await put({ scope: "global", scopeMode: "split" })).status).toBe(422);
    expect((await put({ scope: "!!!", scopeMode: "split" })).status).toBe(422);
    const e = (await (await put({ mode: "x" })).json()) as { error: string; message: string };
    expect(e.error).toBe("invalid");
    expect(e.message).toMatch(/split \/ mcp_only \/ local_first/);
    expect((await put({})).status).toBe(400);
    const raw = await handleApi(
      new Request(`${ORIGIN}/api/preferences`, { method: "PUT", headers: { Cookie: (await session(userId)).cookie, ...X, "Content-Type": "text/plain" }, body: "mode=split" }),
      (await session(userId)).env,
      "/api/preferences",
      "PUT",
    );
    expect(raw.status).toBe(400);
    expect((await call("DELETE", "/api/preferences", { headers: X })).status).toBe(405);
    expect((await getPreferences(db, userId)).mode).toBe("split");
  });

  it("CSRF: PUT needs X-Requested-With and a same-origin Origin", async () => {
    const userId = await newUser(db, "prefs");
    const { call } = await session(userId);
    expect((await call("PUT", "/api/preferences", { body: { mode: "local_first" } })).status).toBe(403);
    expect((await call("PUT", "/api/preferences", { body: { mode: "local_first" }, headers: { ...X, Origin: "https://evil.example" } })).status).toBe(403);
    expect((await getPreferences(db, userId)).mode).toBe("split");
    expect((await call("PUT", "/api/preferences", { body: { mode: "local_first" }, headers: { ...X, Origin: ORIGIN } })).status).toBe(200);
  });

  it("users are isolated", async () => {
    const a = await newUser(db, "prefs");
    const b = await newUser(db, "prefs");
    await (await session(a)).call("PUT", "/api/preferences", { body: { mode: "mcp_only", scope: "x-repo", scopeMode: "local_first" }, headers: X });
    const pb = (await (await (await session(b)).call("GET", "/api/preferences")).json()) as Prefs;
    expect(pb).toMatchObject({ mode: "split", overrides: [] });
    expect((await getPreferences(db, a)).scopeOverrides).toEqual({ "x-repo": "local_first" });
  });
});

describe("/api/me", () => {
  it("returns basic account info and counts, never secrets", async () => {
    const userId = `me-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    await ensureUser(db, userId, { displayName: "Alice", email: `${userId}@example.com`, role: "admin" });
    await linkIdentity(db, userId, { provider: "google", subject: `g-${userId}`, email: `${userId}@example.com` });
    await linkIdentity(db, userId, { provider: "github", subject: `gh-${userId}`, display: "alice-gh" });
    const fs = new MemoryFs(db, userId);
    await fs.writeFile("global/a.md", file("a"), { create: true, overwrite: true });
    await fs.writeFile("global/b.md", file("b"), { create: true, overwrite: true });
    await fs.writeFile("projects/demo-repo/c.md", file("c", { type: "project" }), { create: true, overwrite: true });
    await fs.writeFile("projects/demo-repo/d.md", file("d", { type: "project" }), { create: true, overwrite: true });
    await fs.writeFile("projects/other/e.md", file("e", { type: "project" }), { create: true, overwrite: true });
    await fs.delete("projects/other/e.md", { recursive: false });

    const { call, cookie } = await session(userId);
    const r = await call("GET", "/api/me");
    expect(r.status).toBe(200);
    const text = await r.text();
    const me = JSON.parse(text) as Record<string, unknown>;
    expect(me).toMatchObject({
      displayName: "Alice",
      email: `${userId}@example.com`,
      role: "admin",
      providers: ["google", "github"],
      counts: { global: 2, projects: { "demo-repo": 2 }, total: 4 },
      usage: { memories: 4, quota: { maxMemories: 2000, maxBytes: 10 * 1024 * 1024 } },
    });
    expect((me.usage as { bytes: number }).bytes).toBeGreaterThan(100);
    expect(typeof me.createdAt).toBe("string");
    expect(Object.keys(me).sort()).toEqual(["counts", "createdAt", "displayName", "email", "providers", "role", "usage"]);
    expect(text).not.toMatch(/hash|salt|iterations|session|sid|gh-|g-me|secret|password/i);
    expect(text).not.toContain(cookie.split("=")[1]!);
    expect((await call("GET", "/api/me", { cookie: false })).status).toBe(401);
    expect((await call("POST", "/api/me", { headers: X })).status).toBe(405);
  });

  it("users are isolated", async () => {
    const a = await newUser(db, "me");
    const b = await newUser(db, "me");
    await new MemoryFs(db, a).writeFile("global/only-a.md", file("only-a"), { create: true, overwrite: true });
    const mb = (await (await (await session(b)).call("GET", "/api/me")).json()) as { counts: unknown; providers: string[]; displayName: string };
    expect(mb.counts).toEqual({ global: 0, projects: {}, total: 0 });
    expect(mb.providers).toEqual([]);
    expect(mb.displayName).toBe("");
  });
});

describe("/api/fs/info and /api/logout", () => {
  it("info: parsed metadata, related resolved in the same scope then global", async () => {
    const userId = await newUser(db, "info");
    const fs = new MemoryFs(db, userId);
    await fs.writeFile("global/ship-flow.md", file("ship-flow"), { create: true, overwrite: true });
    await fs.writeFile("projects/demo-repo/local-one.md", file("local-one", { type: "project" }), { create: true, overwrite: true });
    await fs.writeFile("projects/demo-repo/main.md", file("main", { type: "project", body: "See [[local-one]] and [[ship-flow]].", related: ["missing-one"] }), {
      create: true,
      overwrite: true,
    });
    await fs.writeFile("projects/demo-repo/main.md", file("main", { type: "project", description: "v2", body: "See [[local-one]] and [[ship-flow]].", related: ["missing-one"] }), {
      create: true,
      overwrite: true,
    });
    const { call } = await session(userId);
    const r = await call("GET", "/api/fs/info?path=projects/demo-repo/main.md");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      path: "projects/demo-repo/main.md",
      scope: "demo-repo",
      name: "main",
      type: "project",
      description: "v2",
      version: 2,
      related: [
        { name: "local-one", path: "projects/demo-repo/local-one.md" },
        { name: "ship-flow", path: "global/ship-flow.md" },
        { name: "missing-one", path: null },
      ],
    });
    expect((await call("GET", "/api/fs/info?path=projects/demo-repo/MEMORY.md")).status).toBe(403);
    expect((await call("GET", "/api/fs/info?path=global/nope.md")).status).toBe(404);
    expect((await (await session(await newUser(db, "info"))).call("GET", "/api/fs/info?path=global/ship-flow.md")).status).toBe(404);
  });

  it("logout: needs the CSRF header, ends the session and clears the cookie", async () => {
    const userId = await newUser(db, "logout");
    const { call, env, cookie } = await session(userId);
    expect((await call("POST", "/api/logout")).status).toBe(403);
    expect((await call("GET", "/api/logout")).status).toBe(405);
    const r = await call("POST", "/api/logout", { headers: X });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, location: "/login" });
    expect(r.headers.get("Set-Cookie")).toMatch(/__Host-session=; .*Max-Age=0/);
    expect(await currentSession(new Request(`${ORIGIN}/edit`, { headers: { Cookie: cookie } }), env)).toBeNull();
    expect((await call("GET", "/api/me")).status).toBe(401);
  });
});

describe("quotas over HTTP", () => {
  it("the file API answers 413 quota with a Chinese message; quota comes from the env vars", async () => {
    const userId = await newUser(db, "quota");
    const { call } = await session(userId, { MAX_MEMORIES_PER_USER: "1" });
    const put = (name: string) => call("PUT", `/api/fs/write?path=global/${name}.md&create=1&overwrite=1`, { body: { content: file(name) }, headers: X });
    expect((await put("a")).status).toBe(200);
    const r = await put("b");
    expect(r.status).toBe(413);
    expect(await r.json()).toMatchObject({ error: "quota", message: expect.stringMatching(/記憶數量上限 \(1 條\)/) });
    expect((await put("a")).status).toBe(200); // updating an existing memory is fine
    const me = (await (await call("GET", "/api/me")).json()) as { usage: { memories: number; quota: { maxMemories: number } } };
    expect(me.usage).toMatchObject({ memories: 1, quota: { maxMemories: 1 } });
  });
});
