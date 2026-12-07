import { beforeAll, describe, expect, it } from "vitest";
import { parseMemoryFile } from "../../src/memory/format";
import type { Memory } from "../../src/memory/types";
import { MemoryStore, StoreError } from "../../src/store/memories";
import { effectiveMode, getPreferences, setPreferences } from "../../src/store/preferences";
import { clock, getDb, newUser } from "./helpers";

let db: D1Database;
beforeAll(async () => {
  db = await getDb();
});

function mem(over: Partial<Memory> & { name: string }): Memory {
  return {
    description: `Description of ${over.name}`,
    type: "user",
    body: `Body of ${over.name}.`,
    related: [],
    ...over,
  };
}

const SHIP: Memory = {
  name: "ship-flow",
  description: "「ship」先給 commit summary 審查, 「ship!」直接 commit/merge/deploy",
  type: "feedback",
  body: "使用者說「ship」時, 先給 commit summary 審查, 不要先 commit; 使用者回 go / ok 後才 commit、merge、deploy。",
  why: "使用者要在 commit 前審查 commit summary (2026-12-07 曾因先 commit 被提醒)。",
  howToApply: "任何 repo 的 commit / merge / deploy 前都先看使用者有沒有說 ship。",
  related: ["artifact-edit-confirm"],
};

describe("MemoryStore", () => {
  it("creates a memory file, index row, FTS row and MEMORY.md", async () => {
    const store = new MemoryStore(db, await newUser(db), clock());
    const res = await store.remember("global", SHIP, "code-cloud");
    expect(res).toMatchObject({ ok: true, status: "created", path: "global/ship-flow.md", version: 1, indexOmitted: 0 });

    const file = await store.getFile("global/ship-flow.md");
    expect(file?.content).toContain("name: ship-flow");
    expect(file?.content).toContain("modified: 2026-12-07T10:00:00.000Z");
    expect(file?.content).toContain("**Why:**");
    const parsed = parseMemoryFile(file!.content, "ship-flow.md");
    expect(parsed.ok).toBe(true);

    const index = await store.getIndexFile("global");
    expect(index).toContain("(ship-flow.md)");

    const found = await store.search("commit summary");
    expect(found.map((m) => m.name)).toEqual(["ship-flow"]);
    // CJK substring (trigram) and short CJK term (LIKE fallback)
    expect((await store.search("審查")).map((m) => m.name)).toEqual(["ship-flow"]);
    expect((await store.search("直接 commit")).map((m) => m.name)).toEqual(["ship-flow"]);
  });

  it("updates bump the version and keep the old content in file_versions", async () => {
    const now = clock();
    const store = new MemoryStore(db, await newUser(db), now);
    await store.remember("claude-memory-mcp", mem({ name: "deploy-via-actions", body: "Deploy via GitHub Actions." }), "chat");
    now.advance(60_000);
    const again = await store.remember("claude-memory-mcp", mem({ name: "deploy-via-actions", body: "Deploy via GitHub Actions." }), "chat");
    expect(again).toMatchObject({ ok: true, status: "unchanged", version: 1 });

    now.advance(60_000);
    const upd = await store.remember(
      "claude-memory-mcp",
      mem({ name: "deploy-via-actions", body: "Deploy only via GitHub Actions, never wrangler deploy in cloud." }),
      "chat",
    );
    expect(upd).toMatchObject({ ok: true, status: "updated", version: 2, path: "projects/claude-memory-mcp/deploy-via-actions.md" });
    const versions = await store.listFileVersions("projects/claude-memory-mcp/deploy-via-actions.md");
    expect(versions).toHaveLength(1);
    expect(versions[0]!.version).toBe(1);
    expect(versions[0]!.content).toContain("Deploy via GitHub Actions.");
    expect((await store.search("wrangler")).map((m) => m.name)).toEqual(["deploy-via-actions"]);
    expect(await store.search("zzzznotfound")).toEqual([]);
  });

  it("rejects invalid memories (missing why, secrets, bad name, MEMORY)", async () => {
    const store = new MemoryStore(db, await newUser(db));
    const noWhy = await store.remember("global", { ...SHIP, why: undefined }, "chat");
    expect(noWhy.ok).toBe(false);
    if (!noWhy.ok) expect(noWhy.errors.map((e) => e.field)).toContain("why");

    const secret = await store.remember("global", mem({ name: "aws", body: "key AKIAIOSFODNN7EXAMPLE here" }), "chat");
    expect(secret.ok).toBe(false);
    if (!secret.ok) expect(secret.errors.map((e) => e.field)).toContain("secret");

    expect((await store.remember("global", mem({ name: "Bad Name" }), "chat")).ok).toBe(false);
    expect((await store.remember("global", mem({ name: "memory" }), "chat")).ok).toBe(false);
    await expect(store.remember("!!!", mem({ name: "x" }), "chat")).rejects.toBeInstanceOf(StoreError);
    expect(await store.listMemories()).toEqual([]);
  });

  it("forget soft-deletes, regenerates the index, and a later write revives the row", async () => {
    const now = clock();
    const store = new MemoryStore(db, await newUser(db), now);
    await store.remember("proj-a", mem({ name: "one" }), "chat");
    await store.remember("proj-a", mem({ name: "two" }), "chat");
    const f = await store.forget("proj-a", "one", "wrong");
    expect(f.path).toBe("projects/proj-a/one.md");
    expect(await store.getFile("projects/proj-a/one.md")).toBeNull();
    const deleted = await store.getFile("projects/proj-a/one.md", true);
    expect(deleted?.deleted_at).not.toBeNull();
    expect(deleted?.content).toContain("name: one");
    expect(await store.getIndexFile("proj-a")).not.toContain("(one.md)");
    expect((await store.search("Body of one")).map((m) => m.name)).not.toContain("one");
    await expect(store.forget("proj-a", "one", "again")).rejects.toBeInstanceOf(StoreError);

    const revived = await store.remember("proj-a", mem({ name: "one", body: "Revived body." }), "chat");
    expect(revived).toMatchObject({ ok: true, status: "created", version: 2 });

    await store.forget("proj-a", "one", "x");
    await store.forget("proj-a", "two", "x");
    expect(await store.getIndexFile("proj-a")).toBe("");
    expect(await store.listScopes()).toEqual([]);
  });

  it("detects likely duplicates in the same scope and global", async () => {
    const store = new MemoryStore(db, await newUser(db));
    await store.remember("global", SHIP, "chat");
    await store.remember("global", mem({ name: "likes-tea", description: "User drinks green tea", body: "The user likes green tea in the morning." }), "chat");
    const res = await store.remember(
      "global",
      {
        ...SHIP,
        name: "commit-review",
        description: "說 ship 時先給 commit summary 審查",
        body: "使用者說 ship 時要先給 commit summary 審查, 回 ok 後才 commit、merge、deploy。",
      },
      "chat",
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.possibleDuplicates.map((d) => d.name)).toEqual(["ship-flow"]);
      expect(res.possibleDuplicates[0]!.similarity).toBeGreaterThan(0.35);
    }
    const unrelated = await store.remember("proj-x", mem({ name: "db-choice", description: "Use D1 for storage", body: "Chose Cloudflare D1 because it supports FTS5." }), "chat");
    if (unrelated.ok) expect(unrelated.possibleDuplicates).toEqual([]);
  });

  it("filters by scope and type; users are isolated", async () => {
    const userA = await newUser(db);
    const userB = await newUser(db);
    const a = new MemoryStore(db, userA);
    const b = new MemoryStore(db, userB);
    await a.remember("global", mem({ name: "pref", body: "shared keyword pineapple" }), "chat");
    await a.remember("proj-a", mem({ name: "pa", type: "reference", body: "pineapple in project a" }), "chat");
    await a.remember("proj-b", mem({ name: "pb", body: "pineapple in project b" }), "chat");
    await b.remember("global", mem({ name: "other-user", body: "pineapple of user b" }), "chat");

    const names = async (p: Promise<{ name: string }[]>) => (await p).map((m) => m.name).sort();
    expect(await names(a.search("pineapple"))).toEqual(["pa", "pb", "pref"]);
    expect(await names(a.search("pineapple", { scopes: ["proj-a"] }))).toEqual(["pa"]);
    expect(await names(a.search("pineapple", { scopes: ["proj-a", "global"] }))).toEqual(["pa", "pref"]);
    expect(await names(a.search("pineapple", { type: "reference" }))).toEqual(["pa"]);
    expect(await names(a.listMemories({ scopes: ["proj-b"] }))).toEqual(["pb"]);
    expect(await names(b.search("pineapple"))).toEqual(["other-user"]);
    expect(await b.getFile("projects/proj-a/pa.md")).toBeNull();
    const scopes = (await a.listScopes()).map((s) => s.scope);
    expect(scopes[0]).toBe("global");
    expect([...scopes].sort()).toEqual(["global", "proj-a", "proj-b"]);
  });

  it("imports native files: created, unchanged, conflict, invalid, MEMORY.md skipped", async () => {
    const store = new MemoryStore(db, await newUser(db));
    const native = (name: string, body: string, type = "user") =>
      `---\nname: ${name}\ndescription: ${name} description\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;
    const r1 = await store.importFiles("my-repo", [
      { filename: "MEMORY.md", content: "- [A](a.md) — a" },
      { filename: "alpha.md", content: native("alpha", "Alpha fact. See [[beta]].") },
      { filename: "beta.md", content: native("beta", "Beta fact.") },
      { filename: "gamma.md", content: native("gamma", "No why.", "feedback") },
      { filename: "wrong-name.md", content: native("delta", "Mismatch.") },
      { filename: "leak.md", content: native("leak", "token = ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789") },
    ]);
    const status = Object.fromEntries(r1.results.map((r) => [r.filename, r.status]));
    expect(status).toEqual({
      "MEMORY.md": "skipped",
      "alpha.md": "created",
      "beta.md": "created",
      "gamma.md": "invalid",
      "wrong-name.md": "invalid",
      "leak.md": "invalid",
    });
    const idx = await store.getIndexFile("my-repo");
    expect(idx).toContain("(alpha.md)");
    expect(idx).toContain("(beta.md)");

    const r2 = await store.importFiles("my-repo", [
      { filename: "alpha.md", content: native("alpha", "Alpha fact. See [[beta]].") },
      { filename: "beta.md", content: native("beta", "Beta changed.") },
    ]);
    expect(r2.results.map((r) => r.status)).toEqual(["unchanged", "conflict"]);
    const r3 = await store.importFiles("my-repo", [{ filename: "beta.md", content: native("beta", "Beta changed.") }], { overwrite: true });
    expect(r3.results.map((r) => r.status)).toEqual(["updated"]);
    expect((await store.getFile("projects/my-repo/beta.md"))?.version).toBe(2);
  });

  it("keeps MEMORY.md within the limits with many memories", async () => {
    const store = new MemoryStore(db, await newUser(db));
    const files = Array.from({ length: 230 }, (_, i) => ({
      filename: `item-${i}.md`,
      content: `---\nname: item-${i}\ndescription: ${"很長的描述 ".repeat(20).slice(0, 140)} ${i}\nmetadata:\n  type: reference\n---\n\nItem ${i} body text.\n`,
    }));
    const res = await store.importFiles("big", files);
    expect(res.results.every((r) => r.status === "created")).toBe(true);
    expect(res.indexOmitted).toBeGreaterThan(0);
    const idx = await store.getIndexFile("big");
    const lines = idx.trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(200);
    expect(new TextEncoder().encode(idx).length).toBeLessThanOrEqual(25 * 1024);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(150);
    expect(lines.at(-1)).toContain("recall");
  });

  it("consolidation materials: duplicates, stale project memories, short memories", async () => {
    const now = clock("2026-06-01T00:00:00.000Z");
    const store = new MemoryStore(db, await newUser(db), now);
    await store.remember(
      "proj-c",
      mem({ name: "old-deadline", type: "project", body: "Launch planned for 2026-06-30 with the beta group.", why: "Agreed with PM.", howToApply: "Plan work around it." }),
      "chat",
    );
    now.set("2026-12-07T00:00:00.000Z");
    await store.remember("proj-c", mem({ name: "tiny", body: "ok" }), "chat");
    await store.remember("proj-c", mem({ name: "deploy-rule", description: "Deploy through GitHub Actions only", body: "Always deploy through GitHub Actions; never run wrangler deploy from a cloud session." }), "chat");
    await store.remember("proj-c", mem({ name: "deploy-rule-2", description: "Deploy through GitHub Actions", body: "Deploy through GitHub Actions only; wrangler deploy from a cloud session fails." }), "chat");
    const m = await store.consolidationMaterials("proj-c");
    expect(m.memories).toHaveLength(4);
    expect(m.staleProjects.map((x) => x.name)).toEqual(["old-deadline"]);
    expect(m.short.map((x) => x.name)).toEqual(["tiny"]);
    expect(m.duplicateGroups, JSON.stringify(m.duplicateGroups)).toHaveLength(1);
    expect(m.duplicateGroups[0]!.names).toEqual(["deploy-rule", "deploy-rule-2"]);
    expect(m.index).toContain("(deploy-rule.md)");
  });

  it("rebuildDerived restores index/FTS from files", async () => {
    const store = new MemoryStore(db, await newUser(db));
    await store.remember("global", SHIP, "chat");
    await store.remember("proj-r", mem({ name: "rr", body: "rebuild me please" }), "chat");
    expect(await store.rebuildDerived()).toBe(2);
    expect((await store.search("rebuild")).map((m) => m.name)).toEqual(["rr"]);
    expect((await store.listScopes()).length).toBe(2);
  });
});

describe("preferences", () => {
  it("defaults to split, supports per-scope overrides", async () => {
    const user = await newUser(db);
    expect((await getPreferences(db, user)).mode).toBe("split");
    await setPreferences(db, user, { mode: "mcp_only" });
    let p = await setPreferences(db, user, { scopeOverrides: { "proj-a": "local_first" } });
    expect(effectiveMode(p, "proj-a")).toBe("local_first");
    expect(effectiveMode(p, "proj-b")).toBe("mcp_only");
    p = await setPreferences(db, user, { scopeOverrides: { "proj-a": null } });
    expect(effectiveMode(p, "proj-a")).toBe("mcp_only");
    expect(await getPreferences(db, user)).toMatchObject({ mode: "mcp_only", scopeOverrides: {} });
  });
});
