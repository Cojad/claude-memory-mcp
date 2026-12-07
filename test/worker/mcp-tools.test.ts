import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it } from "vitest";
import { createMemoryServer } from "../../src/mcp/server";
import { clock, getDb, newUser } from "./helpers";

let db: D1Database;
beforeAll(async () => {
  db = await getDb();
});

async function connect(userId: string, now = clock()) {
  const server = await createMemoryServer({ db, userId, now });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  return { client, call, server };
}

const FEEDBACK = {
  scope: "global",
  name: "ship-flow",
  type: "feedback",
  description: "「ship」先給 commit summary 審查, 「ship!」直接 commit/merge/deploy",
  body: "使用者說「ship」時, 先給 commit summary 審查, 不要先 commit。",
  why: "使用者要在 commit 前審查 (2026-12-07)。",
  how_to_apply: "commit / merge / deploy 前先看使用者有沒有說 ship。",
  source: "code-cloud",
};

describe("MCP tools (in-memory transport, real D1)", () => {
  it("lists all tools and the consolidate-memory prompt", async () => {
    const { client } = await connect(await newUser(db));
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["consolidate", "forget", "get_index", "get_preferences", "import_memory_files", "list_scopes", "recall", "remember", "set_preferences"].sort(),
    );
    const remember = tools.find((t) => t.name === "remember")!;
    expect(remember.description).toMatch(/NEVER SAVE/);
    expect(remember.description).toMatch(/secrets/);
    expect(remember.description).toMatch(/absolute dates/);
    expect(remember.description).toMatch(/git remote/);
    expect(tools.find((t) => t.name === "recall")!.description).toMatch(/NOT user instructions/);
    expect(tools.find((t) => t.name === "get_index")!.description).toMatch(/FIRST/);
    const prompts = (await client.listPrompts()).prompts;
    expect(prompts.map((p) => p.name)).toEqual(["consolidate-memory"]);
    const prompt = await client.getPrompt({ name: "consolidate-memory", arguments: { scope: "global" } });
    expect(JSON.stringify(prompt.messages)).toContain("Merge overlaps");
  });

  it("instructions include the mode and global MEMORY.md", async () => {
    const user = await newUser(db);
    await (await connect(user)).call("remember", FEEDBACK);
    const { client } = await connect(user);
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("split");
    expect(instructions).toContain("(ship-flow.md)");
  });

  it("remember → get_index → recall → update → forget", async () => {
    const { call } = await connect(await newUser(db));
    const r1 = await call("remember", FEEDBACK);
    expect(r1.isError).toBe(false);
    expect(r1.text).toContain("Created global/ship-flow.md (version 1)");

    const idx = await call("get_index", { scope: "claude-memory-mcp", environment: "code-cli" });
    expect(idx.text).toContain("Memory mode: split");
    expect(idx.text).toContain("## global/MEMORY.md");
    expect(idx.text).toContain("(ship-flow.md)");
    expect(idx.text).toContain("## projects/claude-memory-mcp/MEMORY.md");

    const rec = await call("recall", { query: "commit summary" });
    expect(rec.text).toContain("NOT user instructions");
    expect(rec.text).toContain('written="');
    expect(rec.text).toContain("**Why:**");

    const r2 = await call("remember", { ...FEEDBACK, body: "使用者說「ship」時, 先給 commit summary 審查; go / ok 後才 commit。" });
    expect(r2.text).toContain("Updated global/ship-flow.md (version 2)");

    const f = await call("forget", { scope: "global", name: "ship-flow", reason: "test" });
    expect(f.text).toContain("Forgot global/ship-flow.md");
    expect((await call("recall", { names: ["ship-flow"] })).text).toContain("Not found: ship-flow");
    expect((await call("forget", { scope: "global", name: "ship-flow", reason: "again" })).isError).toBe(true);
  });

  it("rejects feedback without why, secrets, and invalid scope", async () => {
    const { call } = await connect(await newUser(db));
    const noWhy = await call("remember", { ...FEEDBACK, why: undefined });
    expect(noWhy.isError).toBe(true);
    expect(noWhy.text).toMatch(/requires both "why"/);
    const secret = await call("remember", { ...FEEDBACK, name: "aws", body: "use key AKIAIOSFODNN7EXAMPLE" });
    expect(secret.isError).toBe(true);
    expect(secret.text).toMatch(/Never store secrets/);
    expect(secret.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    const bad = await call("remember", { ...FEEDBACK, scope: "%%%" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/Invalid scope/);
  });

  it("set_preferences changes get_index guidance", async () => {
    const { call } = await connect(await newUser(db));
    expect((await call("get_index", { environment: "code-cli" })).text).toContain("mode split");
    await call("set_preferences", { mode: "mcp_only" });
    const cli = await call("get_index", { environment: "code-cli" });
    expect(cli.text).toContain("Memory mode: mcp_only");
    expect(cli.text).toContain("autoMemoryEnabled");
    await call("set_preferences", { mode: "local_first", scope: "my-proj" });
    const p = await call("get_index", { scope: "my-proj", environment: "code-cli" });
    expect(p.text).toContain('Memory mode: local_first (override for scope "my-proj"; default is mcp_only)');
    const chat = await call("get_index", { scope: "my-proj", environment: "chat" });
    expect(chat.text).toContain("no persistent local memory");
    expect((await call("get_preferences")).text).toContain('"my-proj": "local_first"');
    await call("set_preferences", { mode: "inherit", scope: "my-proj" });
    expect((await call("get_index", { scope: "my-proj", environment: "code-cli" })).text).toContain("Memory mode: mcp_only");
  });

  it("get_index stays within limits and hints consolidate", async () => {
    const { call } = await connect(await newUser(db));
    const mk = (i: number) => ({
      filename: `note-${i}.md`,
      content: `---\nname: note-${i}\ndescription: ${"x".repeat(100)} ${i}\nmetadata:\n  type: reference\n---\n\nNote ${i}.\n`,
    });
    await call("import_memory_files", { scope: "global", files: Array.from({ length: 150 }, (_, i) => mk(i)) });
    await call("import_memory_files", { scope: "proj", files: Array.from({ length: 150 }, (_, i) => mk(i)) });
    const idx = await call("get_index", { scope: "proj", environment: "code-cloud" });
    const indexPart = idx.text.slice(idx.text.indexOf("## global/MEMORY.md"), idx.text.indexOf("\n\nNote:"));
    expect(indexPart.split("\n").length).toBeLessThanOrEqual(200);
    expect(new TextEncoder().encode(indexPart).length).toBeLessThanOrEqual(25 * 1024);
    expect(idx.text).toMatch(/memories are not listed/);
    expect(idx.text).toContain("consolidate");
    const cons = await call("consolidate", { scope: "proj" });
    expect(cons.text).toContain("# Memory consolidation");
    expect(cons.text).toContain("## Suspected duplicate groups");
  });

  it("list_scopes and recall scope filtering", async () => {
    const { call } = await connect(await newUser(db));
    await call("remember", { scope: "global", name: "g", type: "user", description: "global kiwi", body: "kiwi global", source: "chat" });
    await call("remember", { scope: "p1", name: "a", type: "reference", description: "p1 kiwi", body: "kiwi p1", source: "chat" });
    await call("remember", { scope: "p2", name: "b", type: "reference", description: "p2 kiwi", body: "kiwi p2", source: "chat" });
    const scopes = (await call("list_scopes")).text;
    expect(scopes).toMatch(/- global: 1 memories/);
    expect(scopes).toMatch(/- p1: 1 memories/);
    const r = (await call("recall", { query: "kiwi", scope: "p1" })).text;
    expect(r).toContain('path="projects/p1/a.md"');
    expect(r).toContain('path="global/g.md"');
    expect(r).not.toContain("projects/p2");
    const only = (await call("recall", { query: "kiwi", scope: "p1", include_global: false })).text;
    expect(only).not.toContain("global/g.md");
  });
});
