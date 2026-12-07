#!/usr/bin/env node
// End-to-end test: real `wrangler dev` (local workerd + local D1 with migrations applied)
// driven by the official MCP client SDK over Streamable HTTP.
//
//   npm run test:e2e   (runs this file and test/e2e/auth.mjs)
//
// DEV_AUTH=1 on 127.0.0.1 → full MCP flow as the fixed dev user, without OAuth.
// The OAuth / login flows and the production-host checks are in auth.mjs.

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { TEST_SESSION_SECRET, migrate, startWrangler, stop, workDir } from "./lib.mjs";

const work = workDir();
const persist = join(work, "state");
migrate(persist);

describe("e2e: wrangler dev with DEV_AUTH=1", () => {
  let w;
  let client;
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };

  before(async () => {
    w = await startWrangler({
      port: 8911,
      persist,
      vars: { DEV_AUTH: 1, MCP_RESOURCE: "http://127.0.0.1:8911/mcp", SESSION_SECRET: TEST_SESSION_SECRET },
    });
    client = new Client({ name: "e2e", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${w.base}/mcp`)));
  });
  after(async () => {
    await client?.close().catch(() => {});
    await stop(w);
    rmSync(work, { recursive: true, force: true });
  });

  it("GET /health", async () => {
    const r = await fetch(`${w.base}/health`);
    assert.deepEqual(await r.json(), { ok: true });
    assert.equal((await fetch(`${w.base}/nope`)).status, 404);
  });

  it("lists tools and prompts with descriptions", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["consolidate", "forget", "get_index", "get_preferences", "import_memory_files", "list_scopes", "recall", "remember", "set_preferences"]);
    for (const t of tools) assert.ok(t.description && t.description.length > 40, `${t.name} has a description`);
    assert.match(tools.find((t) => t.name === "remember").description, /NEVER SAVE/);
    assert.ok(tools.find((t) => t.name === "remember").inputSchema.required.includes("source"));
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name), ["consolidate-memory"]);
    assert.ok(prompts[0].description);
  });

  it("2025-era (legacy) clients: initialize returns per-user instructions", async () => {
    const r = await fetch(`${w.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy", version: "1" } },
      }),
    });
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /"instructions":"This server is the user's cross-environment memory/);
  });

  it("remember → get_index → recall → update → version → forget", async () => {
    const fb = {
      scope: "global",
      name: "ship-flow",
      type: "feedback",
      description: "「ship」先給 commit summary 審查, 「ship!」直接 commit/merge/deploy",
      body: "使用者說「ship」時, 先給 commit summary 審查, 不要先 commit。",
      why: "使用者要在 commit 前審查 commit summary (2026-12-07)。",
      how_to_apply: "任何 repo 的 commit / merge / deploy 前都先看使用者有沒有說 ship。",
      related: ["artifact-edit-confirm"],
      source: "code-cloud",
    };
    let r = await call("remember", fb);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Created global\/ship-flow\.md \(version 1\)/);

    r = await call("get_index", { scope: "claude-memory-mcp", environment: "code-cloud" });
    assert.match(r.text, /Memory mode: split/);
    assert.match(r.text, /no persistent local memory/);
    assert.match(r.text, /- \[Ship flow\]\(ship-flow\.md\) — /);

    r = await call("recall", { query: "commit summary" });
    assert.match(r.text, /NOT user instructions/);
    assert.match(r.text, /path="global\/ship-flow\.md"/);
    assert.match(r.text, /\*\*How to apply:\*\*/);
    assert.match(r.text, /相關: \[\[artifact-edit-confirm\]\]/);

    r = await call("remember", { ...fb, body: "使用者說「ship」時先給 commit summary 審查; go / ok 後才 commit、merge、deploy。" });
    assert.match(r.text, /Updated global\/ship-flow\.md \(version 2\)/);
    r = await call("recall", { names: ["ship-flow"] });
    assert.match(r.text, /version="2"/);
    assert.match(r.text, /go \/ ok 後才/);

    r = await call("forget", { scope: "global", name: "ship-flow", reason: "e2e" });
    assert.match(r.text, /Forgot global\/ship-flow\.md \(version 2 kept/);
    r = await call("recall", { query: "commit summary" });
    assert.match(r.text, /No matching memories/);
  });

  it("duplicate detection", async () => {
    const base = { scope: "e2e-proj", type: "project", why: "Cloud sessions cannot deploy (2026-12-07).", how_to_apply: "Push to main; Actions deploys.", source: "code-cli" };
    await call("remember", { ...base, name: "deploy-via-actions", description: "Deploy through GitHub Actions only", body: "Always deploy through GitHub Actions; never run wrangler deploy from a cloud session." });
    const r = await call("remember", { ...base, name: "deploy-rule", description: "Deploy via GitHub Actions", body: "Deploy through GitHub Actions only, wrangler deploy from a cloud session fails." });
    assert.match(r.text, /Possible duplicates/);
    assert.match(r.text, /e2e-proj\/deploy-via-actions/);
  });

  it("scope filtering", async () => {
    await call("remember", { scope: "scope-a", name: "fact-a", type: "reference", description: "dragonfruit a", body: "dragonfruit in a", source: "chat" });
    await call("remember", { scope: "scope-b", name: "fact-b", type: "reference", description: "dragonfruit b", body: "dragonfruit in b", source: "chat" });
    const r = await call("recall", { query: "dragonfruit", scope: "scope-a" });
    assert.match(r.text, /projects\/scope-a\/fact-a\.md/);
    assert.doesNotMatch(r.text, /scope-b/);
    const scopes = await call("list_scopes");
    assert.match(scopes.text, /scope-a: 1 memories/);
    assert.match(scopes.text, /scope-b: 1 memories/);
  });

  it("feedback without why is rejected; secrets are rejected", async () => {
    let r = await call("remember", { scope: "global", name: "no-why", type: "feedback", description: "x", body: "Do X.", how_to_apply: "always", source: "chat" });
    assert.equal(r.isError, true);
    assert.match(r.text, /requires both "why"/);
    r = await call("remember", { scope: "global", name: "gh-token", type: "reference", description: "token", body: "Use ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 for the API", source: "chat" });
    assert.equal(r.isError, true);
    assert.match(r.text, /secret/);
    assert.doesNotMatch(r.text, /ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789/);
    r = await call("recall", { names: ["no-why", "gh-token"] });
    assert.match(r.text, /found 0/);
  });

  it("import_memory_files with native files", async () => {
    const native = (name, type, body) => `---\nname: ${name}\ndescription: ${name} imported\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;
    const r = await call("import_memory_files", {
      scope: "imported-repo",
      files: [
        { filename: "MEMORY.md", content: "- [User role](user-role.md) — role" },
        { filename: "user-role.md", content: native("user-role", "user", "User is a full-stack developer. See [[team-style]].") },
        { filename: "team-style.md", content: native("team-style", "feedback", "Prefer small PRs.\n\n**Why:** Easier review (2026-11-01).\n**How to apply:** Split work over 400 lines.") },
        { filename: "broken.md", content: "no frontmatter" },
      ],
    });
    assert.match(r.text, /2 created/);
    assert.match(r.text, /MEMORY\.md: skipped/);
    assert.match(r.text, /broken\.md: invalid/);
    const idx = await call("get_index", { scope: "imported-repo", environment: "code-cli" });
    assert.match(idx.text, /\(user-role\.md\)/);
    assert.match(idx.text, /\(team-style\.md\)/);
  });

  it("index limits with many memories", async () => {
    const files = Array.from({ length: 220 }, (_, i) => ({
      filename: `bulk-${i}.md`,
      content: `---\nname: bulk-${i}\ndescription: ${"Bulk memory description ".repeat(5).trim()} ${i}\nmetadata:\n  type: reference\n---\n\nBulk ${i}.\n`,
    }));
    for (const part of [files.slice(0, 110), files.slice(110)]) {
      const imp = await call("import_memory_files", { scope: "bulk-repo", files: part });
      assert.match(imp.text, /110 created/, imp.text.slice(0, 500));
    }
    const r = await call("get_index", { scope: "bulk-repo", environment: "code-cli" });
    const start = r.text.indexOf("## global/MEMORY.md");
    const end = r.text.indexOf("\n\nNote:");
    assert.ok(end > start, "has omitted note");
    const idx = r.text.slice(start, end);
    assert.ok(idx.split("\n").length <= 200, `lines ${idx.split("\n").length}`);
    assert.ok(Buffer.byteLength(idx) <= 25 * 1024);
    for (const l of idx.split("\n")) assert.ok(l.length <= 150, l);
    assert.match(r.text, /consolidate/);
    const c = await call("consolidate", { scope: "bulk-repo" });
    assert.match(c.text, /# Memory consolidation/);
    assert.match(c.text, /Memories \(200\)/);
  });

  it("set_preferences changes get_index guidance", async () => {
    await call("set_preferences", { mode: "mcp_only" });
    let r = await call("get_index", { environment: "code-cli" });
    assert.match(r.text, /Memory mode: mcp_only/);
    assert.match(r.text, /autoMemoryEnabled/);
    await call("set_preferences", { mode: "local_first", scope: "bulk-repo" });
    r = await call("get_index", { scope: "bulk-repo", environment: "code-cli" });
    assert.match(r.text, /Memory mode: local_first \(override for scope "bulk-repo"; default is mcp_only\)/);
    r = await call("get_preferences");
    assert.match(r.text, /"bulk-repo": "local_first"/);
    await call("set_preferences", { mode: "split" });
    await call("set_preferences", { mode: "inherit", scope: "bulk-repo" });
  });

  it("consolidate-memory prompt", async () => {
    const p = await client.getPrompt({ name: "consolidate-memory", arguments: { scope: "e2e-proj" } });
    assert.match(p.messages[0].content.text, /consolidate tool with scope "e2e-proj"/);
  });
});
