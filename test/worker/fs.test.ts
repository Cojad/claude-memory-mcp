import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { serializeMemory } from "../../src/memory/format";
import type { Memory } from "../../src/memory/types";
import { FsError, MemoryFs } from "../../src/store/fs";
import { MemoryStore } from "../../src/store/memories";
import { handleApi } from "../../src/web/api";
import { startSession } from "../../src/web/http";
import { clock, getDb, newUser } from "./helpers";

let db: D1Database;
beforeAll(async () => {
  db = await getDb();
});

function file(name: string, over: Partial<Memory> = {}): string {
  return serializeMemory({
    name,
    description: `Description of ${name}`,
    type: "feedback",
    body: `Body of ${name}.`,
    why: "because",
    howToApply: "always",
    related: [],
    ...over,
  });
}

async function fsFor(prefix = "fs") {
  const now = clock();
  const userId = await newUser(db, prefix);
  return { fs: new MemoryFs(db, userId, now), now, userId };
}

async function fsError(p: Promise<unknown>): Promise<FsError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof FsError) return e;
    throw e;
  }
  throw new Error("expected an FsError");
}

describe("MemoryFs: tree and CRUD", () => {
  it("root, global/, projects/ always exist; files appear with MEMORY.md", async () => {
    const { fs } = await fsFor();
    expect(await fs.readDirectory("/")).toEqual([
      ["global", "directory"],
      ["projects", "directory"],
    ]);
    expect(await fs.readDirectory("global")).toEqual([]);
    expect(await fs.readDirectory("projects")).toEqual([]);
    expect((await fs.stat("/global")).type).toBe("directory");

    const out = await fs.writeFile("global/ship-flow.md", file("ship-flow"), { create: true, overwrite: false });
    expect(out).toMatchObject({ status: "created", path: "global/ship-flow.md", version: 1 });
    expect(out.content).toContain("modified: 2026-12-07T10:00:00.000Z");
    await fs.writeFile("projects/claude-memory-mcp/deploy-via-actions.md", file("deploy-via-actions", { type: "project" }), { create: true, overwrite: true });

    expect(await fs.readDirectory("global")).toEqual([
      ["MEMORY.md", "file"],
      ["ship-flow.md", "file"],
    ]);
    expect(await fs.readDirectory("projects")).toEqual([["claude-memory-mcp", "directory"]]);
    const st = await fs.stat("global/ship-flow.md");
    expect(st).toMatchObject({ type: "file", readonly: false, version: 1 });
    expect(st.size).toBeGreaterThan(50);
    expect(st.mtime).toBe(Date.parse("2026-12-07T10:00:00.000Z"));
    expect((await fs.stat("global/MEMORY.md")).readonly).toBe(true);
    const idx = await fs.readFile("projects/claude-memory-mcp/MEMORY.md");
    expect(idx.content).toContain("- [Deploy via actions](deploy-via-actions.md) — Description of deploy-via-actions");
    expect(idx.readonly).toBe(true);
  });

  it("paths outside the memory tree read as not found, writes as invalid path", async () => {
    const { fs } = await fsFor();
    expect((await fsError(fs.stat(".vscode/settings.json"))).code).toBe("not_found");
    expect((await fsError(fs.readFile("global/Not Valid.md"))).code).toBe("not_found");
    expect((await fsError(fs.stat("global/nope.md"))).code).toBe("not_found");
    expect((await fsError(fs.stat("projects/nope"))).code).toBe("not_found");
    expect((await fsError(fs.writeFile("global/Bad Name.md", file("x"), { create: true, overwrite: true }))).code).toBe("invalid_path");
    expect((await fsError(fs.writeFile("projects/../global/x.md", file("x"), { create: true, overwrite: true }))).code).toBe("invalid_path");
    expect((await fsError(fs.writeFile("notes/x.md", file("x"), { create: true, overwrite: true }))).code).toBe("invalid_path");
  });

  it("validation errors (Chinese) and secret detection reject the write", async () => {
    const { fs } = await fsFor();
    let e = await fsError(fs.writeFile("global/a.md", "just text", { create: true, overwrite: true }));
    expect(e.code).toBe("invalid");
    expect(e.errors[0]?.message).toMatch(/frontmatter/);
    e = await fsError(fs.writeFile("global/a.md", file("b"), { create: true, overwrite: true }));
    expect(e.errors.map((x) => x.message).join()).toMatch(/必須等於檔名/);
    e = await fsError(fs.writeFile("global/a.md", file("a", { why: undefined }), { create: true, overwrite: true }));
    expect(e.errors.map((x) => x.message).join()).toMatch(/必須有 \*\*Why:\*\*/);
    e = await fsError(fs.writeFile("global/a.md", file("a", { body: "token: ghp_0123456789abcdefghijABCDEFGHIJ0123456789" }), { create: true, overwrite: true }));
    expect(e.errors.some((x) => x.field === "secret" && /秘密/.test(x.message))).toBe(true);
    expect((await fsError(fs.stat("global/a.md"))).code).toBe("not_found");
  });

  it("create / overwrite flags, unchanged writes, MEMORY.md is read-only", async () => {
    const { fs, now } = await fsFor();
    expect((await fsError(fs.writeFile("global/a.md", file("a"), { create: false, overwrite: true }))).code).toBe("not_found");
    await fs.writeFile("global/a.md", file("a"), { create: true, overwrite: false });
    expect((await fsError(fs.writeFile("global/a.md", file("a"), { create: true, overwrite: false }))).code).toBe("exists");
    now.advance(1000);
    expect((await fs.writeFile("global/a.md", file("a"), { create: true, overwrite: true })).status).toBe("unchanged");
    const upd = await fs.writeFile("global/a.md", file("a", { body: "New body." }), { create: false, overwrite: true });
    expect(upd).toMatchObject({ status: "updated", version: 2 });

    expect((await fsError(fs.writeFile("global/MEMORY.md", "x", { create: true, overwrite: true }))).code).toBe("readonly");
    expect((await fsError(fs.delete("global/MEMORY.md", { recursive: false }))).code).toBe("readonly");
    expect((await fsError(fs.rename("global/MEMORY.md", "global/x.md", { overwrite: false }))).code).toBe("readonly");
    expect((await fsError(fs.delete("global", { recursive: true }))).code).toBe("readonly");
  });

  it("createDirectory = new empty scope; delete is soft and recursive only on request", async () => {
    const { fs } = await fsFor();
    await fs.createDirectory("projects/new-repo");
    expect(await fs.readDirectory("projects")).toEqual([["new-repo", "directory"]]);
    expect(await fs.readDirectory("projects/new-repo")).toEqual([]);
    expect((await fsError(fs.createDirectory("projects/new-repo"))).code).toBe("exists");
    expect((await fsError(fs.createDirectory("global/sub"))).code).toBe("invalid_path");
    expect((await fsError(fs.createDirectory("projects/Bad Scope"))).code).toBe("invalid_path");

    await fs.writeFile("projects/new-repo/a.md", file("a"), { create: true, overwrite: true });
    await fs.writeFile("projects/new-repo/b.md", file("b"), { create: true, overwrite: true });
    expect((await fsError(fs.delete("projects/new-repo", { recursive: false }))).code).toBe("not_empty");
    expect(await fs.delete("projects/new-repo/a.md", { recursive: false })).toEqual({ deleted: ["projects/new-repo/a.md"] });
    expect((await fsError(fs.readFile("projects/new-repo/a.md"))).code).toBe("not_found");
    expect((await fs.listVersions("projects/new-repo/a.md")).versions[0]).toMatchObject({ version: 1, deleted: true });

    await fs.delete("projects/new-repo", { recursive: true });
    expect(await fs.readDirectory("projects")).toEqual([]);
    expect((await fsError(fs.delete("projects/new-repo", { recursive: true }))).code).toBe("not_found");
  });
});

describe("MemoryFs: rename, versions, isolation", () => {
  it("rename updates the frontmatter name, index and [[links]] / related of other memories", async () => {
    const { fs } = await fsFor();
    await fs.writeFile("global/old-name.md", file("old-name"), { create: true, overwrite: true });
    await fs.writeFile("global/linker.md", file("linker", { body: "See [[old-name]] for details.", related: ["old-name"] }), { create: true, overwrite: true });
    await fs.writeFile("projects/p/user-of-global.md", file("user-of-global", { related: ["old-name"] }), { create: true, overwrite: true });

    const r = await fs.rename("global/old-name.md", "global/new-name.md", { overwrite: false });
    expect(r.moved).toEqual(["global/new-name.md"]);
    expect(r.relinked.sort()).toEqual(["global/linker.md", "projects/p/user-of-global.md"]);
    const moved = await fs.readFile("global/new-name.md");
    expect(moved.content).toContain("name: new-name");
    expect((await fsError(fs.readFile("global/old-name.md"))).code).toBe("not_found");
    const linker = (await fs.readFile("global/linker.md")).content;
    expect(linker).toContain("See [[new-name]] for details.");
    expect(linker).not.toContain("old-name");
    expect((await fs.readFile("global/MEMORY.md")).content).toContain("(new-name.md)");
    expect((await fs.readFile("global/MEMORY.md")).content).not.toContain("(old-name.md)");

    // move to another scope, keep the name
    await fs.rename("global/new-name.md", "projects/p/new-name.md", { overwrite: false });
    expect((await fs.readDirectory("projects/p")).map(([n]) => n)).toEqual(["MEMORY.md", "new-name.md", "user-of-global.md"]);

    // existing target
    await fs.writeFile("projects/p/other.md", file("other"), { create: true, overwrite: true });
    expect((await fsError(fs.rename("projects/p/other.md", "projects/p/new-name.md", { overwrite: false }))).code).toBe("exists");
    expect((await fsError(fs.rename("projects/p/other.md", "projects/p/Bad.md", { overwrite: false }))).code).toBe("invalid_path");
  });

  it("renames a project folder (scope)", async () => {
    const { fs } = await fsFor();
    await fs.writeFile("projects/old-repo/a.md", file("a"), { create: true, overwrite: true });
    await fs.writeFile("projects/old-repo/b.md", file("b"), { create: true, overwrite: true });
    const r = await fs.rename("projects/old-repo", "projects/new-repo", { overwrite: false });
    expect(r.moved.sort()).toEqual(["projects/new-repo/a.md", "projects/new-repo/b.md"]);
    expect(await fs.readDirectory("projects")).toEqual([["new-repo", "directory"]]);
    expect((await fs.readFile("projects/new-repo/MEMORY.md")).content).toContain("(a.md)");
    expect((await fsError(fs.rename("projects", "projects/x", { overwrite: false }))).code).toBe("readonly");
  });

  it("lists, reads and restores versions (restore = new version, validated)", async () => {
    const { fs, now } = await fsFor();
    await fs.writeFile("global/v.md", file("v", { body: "First." }), { create: true, overwrite: true });
    now.advance(60_000);
    await fs.writeFile("global/v.md", file("v", { body: "Second." }), { create: true, overwrite: true });
    now.advance(60_000);
    await fs.writeFile("global/v.md", file("v", { body: "Third." }), { create: true, overwrite: true });

    const list = await fs.listVersions("global/v.md");
    expect(list.current).toMatchObject({ version: 3, deleted: false });
    expect(list.versions.map((v) => [v.version, v.current])).toEqual([
      [3, true],
      [2, false],
      [1, false],
    ]);
    expect(await fs.readVersion("global/v.md", 1)).toContain("First.");
    expect(await fs.readVersion("global/v.md", 3)).toContain("Third.");
    expect((await fsError(fs.readVersion("global/v.md", 9))).code).toBe("not_found");

    now.advance(60_000);
    const res = await fs.restoreVersion("global/v.md", 1);
    expect(res).toMatchObject({ status: "updated", version: 4 });
    expect((await fs.readFile("global/v.md")).content).toContain("First.");
    expect(await fs.readVersion("global/v.md", 3)).toContain("Third.");
    expect(await fs.listVersions("global/MEMORY.md")).toMatchObject({ versions: [] });

    // a deleted file can be restored from its history
    await fs.delete("global/v.md", { recursive: false });
    await fs.restoreVersion("global/v.md", 2);
    expect((await fs.readFile("global/v.md")).content).toContain("Second.");
  });

  it("users are isolated", async () => {
    const a = await fsFor("iso-a");
    const b = await fsFor("iso-b");
    await a.fs.writeFile("global/private.md", file("private"), { create: true, overwrite: true });
    await a.fs.createDirectory("projects/secret-repo");
    expect((await fsError(b.fs.readFile("global/private.md"))).code).toBe("not_found");
    expect(await b.fs.readDirectory("global")).toEqual([]);
    expect(await b.fs.readDirectory("projects")).toEqual([]);
    expect((await fsError(b.fs.listVersions("global/private.md"))).code).toBe("not_found");
    expect((await fsError(b.fs.delete("global/private.md", { recursive: false }))).code).toBe("not_found");
    expect((await fsError(b.fs.rename("global/private.md", "global/stolen.md", { overwrite: false }))).code).toBe("not_found");
    expect(Object.keys(unzipSync(await b.fs.exportZip()))).toEqual([]);
  });
});

describe("MemoryFs: zip export / import", () => {
  it("round-trips the whole tree in the native layout", async () => {
    const a = await fsFor("zip-a");
    await a.fs.writeFile("global/ship-flow.md", file("ship-flow"), { create: true, overwrite: true });
    await a.fs.writeFile("projects/claude-memory-mcp/deploy.md", file("deploy", { type: "project" }), { create: true, overwrite: true });
    const zip = await a.fs.exportZip();
    const entries = unzipSync(zip);
    expect(Object.keys(entries).sort()).toEqual([
      "global/MEMORY.md",
      "global/ship-flow.md",
      "projects/claude-memory-mcp/MEMORY.md",
      "projects/claude-memory-mcp/deploy.md",
    ]);
    expect(strFromU8(entries["global/ship-flow.md"]!)).toBe((await a.fs.readFile("global/ship-flow.md")).content);

    const b = await fsFor("zip-b");
    const rep = await b.fs.importZip(zip, { overwrite: false });
    expect(rep.counts).toEqual({ created: 2, skipped: 2 });
    expect((await b.fs.readFile("global/ship-flow.md")).content).toContain("name: ship-flow");
    expect((await b.fs.readFile("projects/claude-memory-mcp/MEMORY.md")).content).toContain("(deploy.md)");
    expect((await b.fs.importZip(zip, { overwrite: false })).counts).toEqual({ unchanged: 2, skipped: 2 });

    // a different version: conflict unless overwrite
    const changed = zipSync({ "global/ship-flow.md": strToU8(file("ship-flow", { body: "Changed." })) });
    const conflict = await b.fs.importZip(changed, { overwrite: false });
    expect(conflict.results).toEqual([expect.objectContaining({ path: "global/ship-flow.md", status: "conflict" })]);
    expect((await b.fs.readFile("global/ship-flow.md")).content).not.toContain("Changed.");
    expect((await b.fs.importZip(changed, { overwrite: true })).counts).toEqual({ updated: 1 });
    expect((await b.fs.readFile("global/ship-flow.md")).content).toContain("Changed.");
  });

  it("reports invalid files per file, tolerates one wrapping folder, skips junk", async () => {
    const { fs } = await fsFor("zip-c");
    const zip = zipSync({
      "memory-export/global/good.md": strToU8(file("good")),
      "memory-export/global/bad.md": strToU8("no frontmatter"),
      "memory-export/global/leak.md": strToU8(file("leak", { body: "AKIAIOSFODNN7EXAMPLE is the key" })),
      "memory-export/projects/Bad Scope/x.md": strToU8(file("x")),
      "memory-export/global/notes.txt": strToU8("hello"),
      "memory-export/.DS_Store": strToU8("junk"),
    });
    const rep = await fs.importZip(zip, { overwrite: false });
    const by = Object.fromEntries(rep.results.map((r) => [r.path, r]));
    expect(by["global/good.md"]?.status).toBe("created");
    expect(by["global/bad.md"]?.status).toBe("invalid");
    expect(by["global/bad.md"]?.errors?.[0]?.message).toMatch(/frontmatter/);
    expect(by["global/leak.md"]?.status).toBe("invalid");
    expect(by["global/leak.md"]?.errors?.some((e) => e.field === "secret")).toBe(true);
    expect(by["projects/Bad Scope/x.md"]).toMatchObject({ status: "invalid", message: expect.stringMatching(/scope/) });
    expect(by["global/notes.txt"]?.status).toBe("skipped");
    expect(Object.keys(by)).not.toContain(".DS_Store");
    expect((await fsError(fs.importZip(strToU8("not a zip"), { overwrite: false }))).code).toBe("invalid");
  });
});

describe("file API over HTTP (handleApi)", () => {
  const SECRET = "worker-test-session-secret-0123456789abcdef";
  async function session(userId: string) {
    const env = { DB: db, SESSION_SECRET: SECRET, MCP_RESOURCE: "https://memory.example.com/mcp" } as unknown as Env;
    const h = new Headers();
    await startSession(env, h, userId, "password");
    const cookie = (h.get("Set-Cookie") ?? "").split(";")[0]!;
    const call = (method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
      const url = new URL(path, "https://memory.example.com");
      const headers: Record<string, string> = { Cookie: cookie, ...(init.headers ?? {}) };
      if (init.body !== undefined) headers["Content-Type"] = "application/json";
      return handleApi(new Request(url, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }), env, url.pathname, method);
    };
    return { env, call };
  }
  const X = { "X-Requested-With": "memory-editor" };

  it("requires a session, the CSRF header and a same-origin Origin for writes", async () => {
    const userId = await newUser(db, "api");
    const { env, call } = await session(userId);
    const anon = await handleApi(new Request("https://memory.example.com/api/fs/list?path=/"), env, "/api/fs/list", "GET");
    expect(anon.status).toBe(401);
    expect((await call("GET", "/api/fs/list?path=/")).status).toBe(200);
    const body = { content: file("a") };
    expect((await call("PUT", "/api/fs/write?path=global/a.md&create=1&overwrite=1", { body })).status).toBe(403);
    expect((await call("PUT", "/api/fs/write?path=global/a.md&create=1&overwrite=1", { body, headers: { ...X, Origin: "https://evil.example" } })).status).toBe(403);
    const ok = await call("PUT", "/api/fs/write?path=global/a.md&create=1&overwrite=1", { body, headers: { ...X, Origin: "https://memory.example.com" } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
  });

  it("status codes and payloads", async () => {
    const userId = await newUser(db, "api");
    const { call } = await session(userId);
    const bad = await call("PUT", "/api/fs/write?path=global/a.md&create=1&overwrite=1", { body: { content: "oops" }, headers: X });
    expect(bad.status).toBe(422);
    const err = (await bad.json()) as { error: string; message: string; errors: { message: string }[] };
    expect(err.error).toBe("invalid");
    expect(err.message).toMatch(/驗證失敗/);
    expect(err.errors[0]?.message).toMatch(/frontmatter/);

    expect((await call("PUT", "/api/fs/write?path=global/a.md&create=1&overwrite=1", { body: { content: file("a") }, headers: X })).status).toBe(200);
    const read = await call("GET", "/api/fs/read?path=global/a.md");
    expect(read.headers.get("X-Version")).toBe("1");
    expect(await read.text()).toContain("name: a");
    expect((await call("GET", "/api/fs/read?path=global/MEMORY.md")).headers.get("X-Readonly")).toBe("1");
    expect((await call("PUT", "/api/fs/write?path=global/MEMORY.md&create=1&overwrite=1", { body: { content: "x" }, headers: X })).status).toBe(403);
    expect((await call("GET", "/api/fs/stat?path=global/zzz.md")).status).toBe(404);
    expect((await call("PUT", "/api/fs/write?path=global/a.md&create=1", { body: { content: file("a") }, headers: X })).status).toBe(409);
    expect((await call("POST", "/api/fs/mkdir", { body: { path: "projects/x" }, headers: X })).status).toBe(201);
    expect((await call("POST", "/api/fs/rename", { body: { from: "global/a.md", to: "projects/x/a.md" }, headers: X })).status).toBe(200);
    const versions = (await (await call("GET", "/api/fs/versions?path=projects/x/a.md")).json()) as { versions: unknown[] };
    expect(versions.versions).toHaveLength(1);
    expect((await call("POST", "/api/fs/restore", { body: { path: "global/a.md", version: 1 }, headers: X })).status).toBe(200);
    expect((await call("POST", "/api/fs/delete", { body: { path: "projects/x/a.md" }, headers: X })).status).toBe(200);
    expect((await call("POST", "/api/fs/delete", { body: { path: "projects/x/a.md" }, headers: X })).status).toBe(404);

    const exp = await call("GET", "/api/export.zip");
    expect(exp.headers.get("Content-Type")).toBe("application/zip");
    expect(exp.headers.get("Content-Disposition")).toMatch(/attachment; filename="claude-memory-\d{4}-\d{2}-\d{2}\.zip"/);
    const zip = new Uint8Array(await exp.arrayBuffer());
    expect(Object.keys(unzipSync(zip)).sort()).toEqual(["global/MEMORY.md", "global/a.md"]);

    const other = await session(await newUser(db, "api"));
    expect((await other.call("POST", "/api/import", { headers: { ...X, "Content-Type": "application/zip" } })).status).toBe(422);
    const url = new URL("/api/import", "https://memory.example.com");
    const anon = await handleApi(new Request(url, { method: "POST", headers: { ...X, "Content-Type": "application/zip" }, body: zip }), other.env, url.pathname, "POST");
    expect(anon.status).toBe(401);
  });

  it("import endpoint returns a per-file report", async () => {
    const src = await fsFor("api-imp");
    await src.fs.writeFile("global/x.md", file("x"), { create: true, overwrite: true });
    const zip = await src.fs.exportZip();
    const { env } = await session(await newUser(db, "api"));
    const h = new Headers();
    const dst = await newUser(db, "api");
    await startSession(env, h, dst, "password");
    const cookie = (h.get("Set-Cookie") ?? "").split(";")[0]!;
    const url = new URL("/api/import?overwrite=false", "https://memory.example.com");
    const res = await handleApi(new Request(url, { method: "POST", headers: { Cookie: cookie, ...X, "Content-Type": "application/zip" }, body: zip }), env, url.pathname, "POST");
    expect(res.status).toBe(200);
    const rep = (await res.json()) as { counts: Record<string, number>; summary: string };
    expect(rep.counts).toEqual({ created: 1, skipped: 1 });
    expect(rep.summary).toBe("新增 1、略過 1");
    const store = new MemoryStore(db, dst);
    expect((await store.getFile("global/x.md"))?.content).toContain("name: x");
  });
});
