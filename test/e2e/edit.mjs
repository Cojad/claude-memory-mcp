#!/usr/bin/env node
// End-to-end tests for the online editor (/edit, /api/fs/*, zip export / import) and the
// settings page (/settings), against real `wrangler dev` (local D1 + static assets built by
// scripts/build-edit.mjs). Users sign up with seeded invite codes and a password.
//
// The browser smoke test (Playwright + Chromium) runs when `playwright` can be loaded and
// Chromium starts; otherwise it is skipped with a message.

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Browser, TEST_SESSION_SECRET, inputValue, migrate, seedInvites, startWrangler, stop, workDir } from "./lib.mjs";

const PORT = 8931;
const BASE = `http://127.0.0.1:${PORT}`;
const RESOURCE = `${BASE}/mcp`;
const VSCODE_VERSION = "1.149.0";
const X = { "x-requested-with": "memory-editor" };
const INVITES = { alice: "seed-invite-edit-alice-01", bob: "seed-invite-edit-bob-0002" };
const PASSWORD = "correct horse battery";

const work = workDir();
const persist = join(work, "state");
migrate(persist);
seedInvites(persist, Object.values(INVITES));

let w;
const alice = new Browser();
const bob = new Browser();

before(async () => {
  w = await startWrangler({ port: PORT, persist, vars: { MCP_RESOURCE: RESOURCE, DEV_AUTH: 0, SESSION_SECRET: TEST_SESSION_SECRET } });
  for (const [b, who] of [
    [alice, "alice"],
    [bob, "bob"],
  ]) {
    const page = await b.go(`${BASE}/signup`);
    const csrf = inputValue(page.text, "csrf");
    const r = await b.go(`${BASE}/signup`, {
      method: "POST",
      form: { csrf, kind: "password", invite: INVITES[who], email: `${who}@example.com`, password: PASSWORD, password2: PASSWORD, next: "/account" },
    });
    assert.equal(r.res.status, 200, r.text);
  }
});

after(async () => {
  await stop(w);
  rmSync(work, { recursive: true, force: true });
});

function memoryFile(name, over = {}) {
  const o = { description: `Description of ${name}`, type: "feedback", body: `Body of ${name}.`, why: "because", how: "always", ...over };
  return `---\nname: ${name}\ndescription: ${o.description}\nmetadata:\n  type: ${o.type}\n---\n\n${o.body}\n\n**Why:** ${o.why}\n**How to apply:** ${o.how}\n`;
}

/** Call the file API as a signed-in browser. */
async function api(b, method, path, { body, raw, headers = {}, csrf = true } = {}) {
  const h = { ...(csrf && method !== "GET" ? X : {}), ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (raw !== undefined) h["content-type"] = "application/zip";
  const jar = b.jar(BASE);
  h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  return fetch(`${BASE}${path}`, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: "manual" });
}
const write = (b, path, content, q = "create=1&overwrite=1") => api(b, "PUT", `/api/fs/write?path=${encodeURIComponent(path)}&${q}`, { body: { content } });

describe("e2e edit: pages and headers", () => {
  it("/ and /edit require a session", async () => {
    let r = await fetch(`${BASE}/`, { redirect: "manual" });
    assert.equal(r.headers.get("location"), "/login");
    r = await fetch(`${BASE}/edit`, { redirect: "manual" });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/login?next=/edit");
    r = await fetch(`${BASE}/api/fs/list?path=/`);
    assert.equal(r.status, 401);
    assert.match((await r.json()).message, /登入/);
    r = await alice.request(`${BASE}/`);
    assert.equal(r.headers.get("location"), "/edit");
  });

  it("/edit serves the workbench page with its own CSP", async () => {
    const r = await alice.request(`${BASE}/edit`);
    assert.equal(r.status, 200);
    const csp = r.headers.get("content-security-policy");
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
    assert.match(csp, /worker-src 'self' blob:/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /'unsafe-eval'|https:/);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("cache-control"), "no-store");
    const html = await r.text();
    assert.match(html, /<script type="module" src="\/edit\/static\/boot\.js"><\/script>/);
    assert.doesNotMatch(html, /<script>/, "no inline scripts");
    const cfg = JSON.parse(inputDataSettings(html));
    assert.deepEqual(cfg.workbench.folderUri, { scheme: "memory", authority: "", path: "/" });
    assert.equal(cfg.vscodeBase, `/edit/static/vscode-${VSCODE_VERSION}`);
    assert.match(cfg.workbench.windowIndicator.tooltip, /alice@example\.com/);
    assert.equal(cfg.workbench.windowIndicator.command, "workbench.view.extension.claude-memory");
  });

  it("static assets: workbench (split file reassembled), extension, licenses", async () => {
    const vs = `${BASE}/edit/static/vscode-${VSCODE_VERSION}`;
    let r = await fetch(`${vs}/out/vs/workbench/workbench.web.main.internal.js`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /javascript/);
    assert.match(r.headers.get("cache-control"), /immutable/);
    const js = await r.text();
    assert.ok(js.length > 20_000_000, `workbench bundle is complete (${js.length})`);
    assert.match(js.slice(-2000), /export\s*\{/);
    r = await fetch(`${vs}/workbench.js`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
    r = await fetch(`${vs}/LICENSE.txt`);
    assert.match(await r.text(), /MIT License[\s\S]*Microsoft Corporation/);
    r = await fetch(`${BASE}/edit/static/ext/package.json`);
    assert.equal((await r.json()).browser, "./dist/extension.js");
    r = await fetch(`${BASE}/edit/static/ext/dist/extension.js`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-cache");
    assert.equal((await fetch(`${BASE}/.stamp`)).status, 404);
  });
});

function inputDataSettings(html) {
  const m = /<meta id="memory-edit-config" data-settings="([^"]*)">/.exec(html);
  assert.ok(m, "config meta");
  return m[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

describe("e2e edit: file API", () => {
  it("CSRF: writes need X-Requested-With and a same-origin Origin", async () => {
    let r = await api(alice, "PUT", "/api/fs/write?path=global/a.md&create=1&overwrite=1", { body: { content: memoryFile("a") }, csrf: false });
    assert.equal(r.status, 403);
    r = await api(alice, "PUT", "/api/fs/write?path=global/a.md&create=1&overwrite=1", { body: { content: memoryFile("a") }, headers: { origin: "https://evil.example" } });
    assert.equal(r.status, 403);
  });

  it("CRUD, validation (422), read-only MEMORY.md, rename, versions, restore", async () => {
    let r = await write(alice, "global/ship-flow.md", memoryFile("ship-flow"));
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal((await r.json()).status, "created");

    r = await write(alice, "global/ship-flow.md", memoryFile("ship-flow", { why: "" }));
    assert.equal(r.status, 422);
    let e = await r.json();
    assert.equal(e.error, "invalid");
    assert.ok(e.errors.some((x) => /必須有 \*\*Why:\*\*/.test(x.message)), JSON.stringify(e));
    r = await write(alice, "global/ship-flow.md", memoryFile("ship-flow", { body: "key AKIAIOSFODNN7EXAMPLE" }));
    assert.equal(r.status, 422);
    assert.ok((await r.json()).errors.some((x) => x.field === "secret"));

    r = await api(alice, "GET", "/api/fs/list?path=global");
    assert.deepEqual((await r.json()).entries, [["MEMORY.md", "file"], ["ship-flow.md", "file"]]);
    r = await api(alice, "GET", "/api/fs/stat?path=global/MEMORY.md");
    assert.equal((await r.json()).readonly, true);
    r = await api(alice, "GET", "/api/fs/read?path=global/MEMORY.md");
    assert.match(await r.text(), /\[Ship flow\]\(ship-flow\.md\)/);
    assert.equal((await write(alice, "global/MEMORY.md", "x")).status, 403);
    assert.equal((await api(alice, "POST", "/api/fs/delete", { body: { path: "global/MEMORY.md" } })).status, 403);

    r = await write(alice, "global/ship-flow.md", memoryFile("ship-flow", { body: "Second body." }));
    assert.equal((await r.json()).version, 2);
    r = await api(alice, "GET", "/api/fs/versions?path=global/ship-flow.md");
    assert.deepEqual((await r.json()).versions.map((v) => v.version), [2, 1]);
    r = await api(alice, "GET", "/api/fs/version?path=global/ship-flow.md&v=1");
    assert.match(await r.text(), /Body of ship-flow\./);
    r = await api(alice, "POST", "/api/fs/restore", { body: { path: "global/ship-flow.md", version: 1 } });
    assert.equal((await r.json()).version, 3);

    assert.equal((await api(alice, "POST", "/api/fs/mkdir", { body: { path: "projects/demo-repo" } })).status, 201);
    r = await write(alice, "projects/demo-repo/linker.md", memoryFile("linker", { body: "See [[ship-flow]]." }));
    assert.equal(r.status, 200);
    r = await api(alice, "POST", "/api/fs/rename", { body: { from: "global/ship-flow.md", to: "global/ship-rules.md" } });
    const ren = await r.json();
    assert.deepEqual(ren.moved, ["global/ship-rules.md"]);
    assert.deepEqual(ren.relinked, ["projects/demo-repo/linker.md"]);
    r = await api(alice, "GET", "/api/fs/read?path=projects/demo-repo/linker.md");
    assert.match(await r.text(), /See \[\[ship-rules\]\]\./);
    r = await api(alice, "GET", "/api/fs/read?path=global/ship-rules.md");
    assert.match(await r.text(), /^name: ship-rules$/m);

    r = await api(alice, "POST", "/api/fs/delete", { body: { path: "projects/demo-repo/linker.md" } });
    assert.equal(r.status, 200);
    assert.equal((await api(alice, "GET", "/api/fs/read?path=projects/demo-repo/linker.md")).status, 404);
  });

  it("users are isolated", async () => {
    assert.equal((await api(bob, "GET", "/api/fs/read?path=global/ship-rules.md")).status, 404);
    assert.deepEqual((await (await api(bob, "GET", "/api/fs/list?path=global")).json()).entries, []);
    assert.equal((await api(bob, "POST", "/api/fs/delete", { body: { path: "global/ship-rules.md" } })).status, 404);
  });

  it("zip export → import into another account → conflicts reported, overwrite on request", async () => {
    let r = await api(alice, "GET", "/api/export.zip");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/zip");
    const zip = new Uint8Array(await r.arrayBuffer());
    const names = Object.keys(unzipSync(zip)).sort();
    assert.deepEqual(names, ["global/MEMORY.md", "global/ship-rules.md"]);

    r = await api(bob, "POST", "/api/import", { raw: zip });
    let rep = await r.json();
    assert.deepEqual(rep.counts, { created: 1, skipped: 1 });
    r = await api(bob, "GET", "/api/fs/read?path=global/ship-rules.md");
    assert.match(await r.text(), /name: ship-rules/);

    const changed = zipSync({ "global/ship-rules.md": strToU8(memoryFile("ship-rules", { body: "Bob's version." })) });
    rep = await (await api(bob, "POST", "/api/import", { raw: changed })).json();
    assert.equal(rep.results[0].status, "conflict");
    rep = await (await api(bob, "POST", "/api/import?overwrite=true", { raw: changed })).json();
    assert.equal(rep.results[0].status, "updated");
    const back = unzipSync(new Uint8Array(await (await api(bob, "GET", "/api/export.zip")).arrayBuffer()));
    assert.match(strFromU8(back["global/ship-rules.md"]), /Bob's version\./);
  });
});

// ---------------------------------------------------------------------------
// Settings + MCP guidance

const CLIENT_REDIRECT = "http://127.0.0.1:9998/callback";
const b64url = (b) => Buffer.from(b).toString("base64url");

async function mcpTokenFor(browser) {
  const reg = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "e2e edit", redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = await reg.json();
  const verifier = b64url(randomBytes(32));
  const u = new URL(`${BASE}/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id,
    redirect_uri: CLIENT_REDIRECT,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    state: "st",
    scope: "memory",
    resource: RESOURCE,
  }))
    u.searchParams.set(k, v);
  const consent = await browser.go(u.toString(), {}, [CLIENT_REDIRECT]);
  const done = await browser.go(
    `${BASE}/authorize`,
    { method: "POST", form: { csrf: inputValue(consent.text, "csrf"), handle: inputValue(consent.text, "handle"), decision: "approve" } },
    [CLIENT_REDIRECT],
  );
  assert.ok(done.stopped, "redirected to the client");
  const code = new URL(done.url).searchParams.get("code");
  const tok = await fetch(`${BASE}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLIENT_REDIRECT, client_id, code_verifier: verifier, resource: RESOURCE }).toString(),
  });
  return (await tok.json()).access_token;
}

describe("e2e settings", () => {
  it("page lists the modes and links the other pages", async () => {
    const r = await alice.go(`${BASE}/settings`);
    assert.equal(r.res.status, 200);
    assert.match(r.text, /本機記憶分工/);
    assert.match(r.text, /autoMemoryEnabled/);
    for (const href of ["/edit", "/settings", "/account", "/api/export.zip"]) assert.match(r.text, new RegExp(`href="${href.replace(/\./g, "\\.")}"`));
    assert.match(r.text, /value="split" checked/);
    const acc = await alice.go(`${BASE}/account`);
    assert.match(acc.text, /href="\/settings"/);
    assert.match(acc.text, /href="\/edit"/);
    assert.equal((await fetch(`${BASE}/settings`, { redirect: "manual" })).headers.get("location"), "/login?next=/settings");
  });

  it("changing the mode changes MCP get_index guidance; per-scope override", async () => {
    const token = await mcpTokenFor(alice);
    const client = new Client({ name: "e2e-settings", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const getIndex = async (args) => (await client.callTool({ name: "get_index", arguments: { environment: "code-cli", ...args } })).content.map((c) => c.text).join("\n");
    try {
      assert.match(await getIndex({}), /# Memory mode: split/);

      let page = await alice.go(`${BASE}/settings`);
      let r = await alice.go(`${BASE}/settings`, { method: "POST", form: { csrf: inputValue(page.text, "csrf"), action: "mode", mode: "mcp_only" } });
      assert.equal(r.res.status, 200);
      assert.match(r.text, /已儲存預設模式/);
      assert.match(r.text, /value="mcp_only" checked/);
      const idx = await getIndex({});
      assert.match(idx, /# Memory mode: mcp_only/);
      assert.match(idx, /autoMemoryEnabled/);

      page = await alice.go(`${BASE}/settings`);
      r = await alice.go(`${BASE}/settings`, { method: "POST", form: { csrf: inputValue(page.text, "csrf"), action: "override", scope: "Demo-Repo", mode: "local_first" } });
      assert.match(r.text, /已更新專案覆寫/);
      assert.match(r.text, /<code>demo-repo<\/code>/);
      assert.match(await getIndex({ scope: "demo-repo" }), /# Memory mode: local_first \(override for scope "demo-repo"; default is mcp_only\)/);

      // CSRF is required
      r = await alice.go(`${BASE}/settings`, { method: "POST", form: { action: "mode", mode: "split" } });
      assert.equal(r.res.status, 403);
      assert.match(await getIndex({}), /# Memory mode: mcp_only/);
    } finally {
      await client.close().catch(() => {});
    }
  });

  it("import form reports per-file results", async () => {
    const page = await bob.go(`${BASE}/settings`);
    const fd = new FormData();
    fd.set("csrf", inputValue(page.text, "csrf"));
    fd.set("file", new Blob([zipSync({ "global/from-form.md": strToU8(memoryFile("from-form")), "global/broken.md": strToU8("nope") })]), "m.zip");
    const res = await fetch(`${BASE}/settings/import`, {
      method: "POST",
      body: fd,
      headers: { cookie: [...bob.jar(BASE)].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    const html = await res.text();
    assert.equal(res.status, 200, html);
    assert.match(html, /匯入結果:<\/strong> 新增 1、無效 1/);
    assert.match(html, /frontmatter/);
  });
});

// ---------------------------------------------------------------------------
// Browser smoke test

function loadPlaywright() {
  try {
    return createRequire(import.meta.url)("playwright");
  } catch {
    return null;
  }
}

describe("e2e edit: VS Code workbench in Chromium", () => {
  it("opens /edit, shows the tree, edits and saves, shows validation errors and history", async (t) => {
    const pw = loadPlaywright();
    if (!pw) return t.skip("playwright is not installed");
    let browser;
    try {
      browser = await pw.chromium.launch();
    } catch (e) {
      return t.skip(`Chromium could not start: ${String(e).split("\n")[0]}`);
    }
    // Seed a file for alice.
    const seed = memoryFile("ship-flow", { description: "ship 規則", body: "使用者說 ship 時先給 commit summary。" });
    assert.equal((await write(alice, "global/ship-flow.md", seed)).status, 200);
    const errors = [];
    try {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on("console", (m) => {
        if (m.type() === "error" && /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text());
      });
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      await page.goto(`${BASE}/login?next=/edit`);
      await page.fill("#email", "alice@example.com");
      await page.fill("#password", PASSWORD);
      await Promise.all([page.waitForURL(`${BASE}/edit`), page.click("button[type=submit]")]);

      const row = (name) => page.locator(`.explorer-folders-view .monaco-list-row[aria-label^="${name}"]`);
      await row("global").waitFor({ timeout: 90_000 });
      await row("projects").waitFor();
      await row("global").click();
      await row("ship-flow.md").click();
      const editor = page.locator(".monaco-editor .view-lines").first();
      await editor.waitFor();
      await page.waitForFunction(() => document.querySelector(".monaco-editor .view-lines")?.textContent?.includes("ship-flow"));

      // edit + save
      await editor.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type("\n補充: 在線上編輯器存檔。\n");
      await page.keyboard.press("Control+S");
      let saved = "";
      for (let i = 0; i < 40 && !saved.includes("在線上編輯器存檔"); i++) {
        await page.waitForTimeout(250);
        saved = await (await api(alice, "GET", "/api/fs/read?path=global/ship-flow.md")).text();
      }
      assert.match(saved, /補充: 在線上編輯器存檔。/);
      // the editor shows the stored (canonical) content afterwards
      const modified = /^modified: (.+)$/m.exec(saved)[1];
      await page.waitForFunction((m) => document.querySelector(".monaco-editor .view-lines")?.textContent?.includes(m), modified, { timeout: 10_000 });

      // invalid edit → error notification, nothing stored
      await editor.click();
      await page.keyboard.press("Control+A");
      await page.keyboard.type("not a memory file");
      await page.keyboard.press("Control+S");
      const toast = page.locator(".notifications-toasts .notification-toast", { hasText: "驗證失敗" });
      await toast.waitFor({ timeout: 15_000 });
      assert.match(await toast.innerText(), /frontmatter/);
      assert.match(await (await api(alice, "GET", "/api/fs/read?path=global/ship-flow.md")).text(), /在線上編輯器存檔/);

      // MEMORY.md opens read-only
      await page.keyboard.press("Control+Z");
      await row("MEMORY.md").click();
      await page.waitForFunction(() => document.querySelector(".monaco-editor .view-lines")?.textContent?.includes("ship-flow.md"));
      await page.locator(".editor-instance .monaco-editor .view-lines").first().click();
      await page.keyboard.type("x");
      await page.locator(".monaco-editor-overlaymessage", { hasText: /唯讀|read-only/i }).first().waitFor({ timeout: 10_000 });
      assert.doesNotMatch(await page.locator(".monaco-editor .view-lines").first().innerText(), /^x/);

      // Memory: Show History → diff editor
      await row("ship-flow.md").click();
      await page.keyboard.press("F1");
      await page.keyboard.type("Memory: Show History");
      await page.keyboard.press("Enter");
      const pick = page.locator(".quick-input-list .monaco-list-row", { hasText: "第 1 版" });
      await pick.waitFor({ timeout: 15_000 });
      await pick.click();
      await page.locator(".monaco-diff-editor").first().waitFor({ timeout: 15_000 });
      if (process.env.EDIT_SCREENSHOT) await page.screenshot({ path: process.env.EDIT_SCREENSHOT });
      assert.deepEqual(errors, [], "no CSP violations / page errors");
    } finally {
      await browser.close();
    }
  });
});

describe("e2e edit: sidebar and status bar in Chromium", () => {
  it("views, version history (diff / restore), mode quick pick, account popup, logout", async (t) => {
    const pw = loadPlaywright();
    if (!pw) return t.skip("playwright is not installed");
    let browser;
    try {
      browser = await pw.chromium.launch();
    } catch (e) {
      return t.skip(`Chromium could not start: ${String(e).split("\n")[0]}`);
    }
    const path = "projects/side-repo/sidebar-demo.md";
    assert.equal((await write(alice, path, memoryFile("sidebar-demo", { type: "project", body: "第一版內容。見 [[ship-rules]]。" }))).status, 200);
    const token = await mcpTokenFor(alice);
    const client = new Client({ name: "e2e-sidebar", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const getIndex = async () => (await client.callTool({ name: "get_index", arguments: { environment: "code-cli" } })).content.map((c) => c.text).join("\n");
    const errors = [];
    try {
      const ctx = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      await page.goto(`${BASE}/login?next=/edit`);
      await page.fill("#email", "alice@example.com");
      await page.fill("#password", PASSWORD);
      await Promise.all([page.waitForURL(`${BASE}/edit`), page.click("button[type=submit]")]);
      const row = (name) => page.locator(`.explorer-folders-view .monaco-list-row[aria-label^="${name}"]`);
      await row("projects").waitFor({ timeout: 90_000 });

      // activity bar icon → view container with four views
      const icon = page.locator('.activitybar .action-item a[aria-label^="Claude 記憶"]');
      await icon.waitFor();
      await icon.click();
      const pane = (title) => page.locator(`.part.sidebar .pane:has(.pane-header:has-text("${title}"))`);
      for (const title of ["快速操作", "目前檔案", "版本紀錄", "分工模式"]) await pane(title).locator(".pane-header").waitFor();
      await pane("快速操作").locator(".monaco-list-row", { hasText: "匯出 zip" }).waitFor();
      await pane("目前檔案").getByText("沒有開啟記憶檔").first().waitFor();

      // open the file through the explorer, save once in the editor → two versions
      await page.locator('.activitybar .action-item a[aria-label^="檔案總管"]').click();
      // (projects/side-repo may be rendered as one compact folder row)
      for (const folder of ["projects", "side-repo"]) {
        if (await row("sidebar-demo.md").isVisible()) break;
        const r = page.locator(`.explorer-folders-view .monaco-list-row[aria-label*="${folder}"][aria-expanded="false"]`).first();
        if (await r.count()) await r.click();
        await page.waitForTimeout(500);
      }
      await row("sidebar-demo.md").click();
      await page.waitForFunction(() => document.querySelector(".monaco-editor .view-lines")?.textContent?.includes("sidebar-demo"));
      await page.locator(".monaco-editor .view-lines").first().click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type("\n第二版補充。\n");
      await page.keyboard.press("Control+S");
      await icon.click();
      const versions = pane("版本紀錄").locator(".monaco-list-row");
      await versions.filter({ hasText: /第 2 版・.*目前/ }).waitFor({ timeout: 15_000 });
      await versions.filter({ hasText: "第 1 版・" }).waitFor();
      const info = pane("目前檔案").locator(".monaco-list-row");
      await info.filter({ hasText: "project・專案" }).waitFor({ timeout: 10_000 });
      await info.filter({ hasText: "side-repo" }).waitFor();
      await info.filter({ hasText: "第 2 版" }).waitFor();
      await info.filter({ hasText: "global/ship-rules.md" }).waitFor();
      if (process.env.EDIT_SIDEBAR_SCREENSHOT) await page.locator(".part.sidebar").screenshot({ path: process.env.EDIT_SIDEBAR_SCREENSHOT });

      // click a version → diff editor
      await versions.filter({ hasText: "第 1 版・" }).click();
      await page.locator(".monaco-diff-editor").first().waitFor({ timeout: 15_000 });
      assert.match(await page.locator(".tab.active").innerText(), /sidebar-demo\.md \(第 1 版\) ↔ 目前/);

      // inline restore button → confirmation modal → version 3 with the old content
      const v1 = versions.filter({ hasText: "第 1 版・" });
      await v1.hover();
      await v1.locator('.actions .action-label[aria-label="還原版本"]').click();
      const dialog = page.locator(".monaco-dialog-box");
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /還原成第 1 版/);
      await dialog.locator(".monaco-button", { hasText: "還原" }).first().click();
      await versions.filter({ hasText: /第 3 版・.*目前/ }).waitFor({ timeout: 15_000 });
      assert.doesNotMatch(await (await api(alice, "GET", `/api/fs/read?path=${path}`)).text(), /第二版補充/);

      // mode via the status bar quick pick → /api/preferences and MCP get_index
      const modeItem = page.locator("#claude-memory\\.claude-memory-fs\\.memory\\.mode");
      await modeItem.click();
      const picks = page.locator(".quick-input-list .monaco-list-row");
      await picks.filter({ hasText: "local_first" }).click();
      await page.waitForFunction(() => document.getElementById("claude-memory.claude-memory-fs.memory.mode")?.textContent?.includes("local_first"), null, { timeout: 10_000 });
      assert.equal((await (await api(alice, "GET", "/api/preferences")).json()).mode, "local_first");
      assert.match(await getIndex(), /# Memory mode: local_first/);
      await pane("分工模式").locator(".monaco-list-row", { hasText: /預設模式.*local_first/ }).waitFor();

      // account status bar item → modal with the basics and 「開啟帳號頁」 (new tab)
      await page.locator("#claude-memory\\.claude-memory-fs\\.memory\\.account").click();
      await dialog.waitFor();
      const text = await dialog.innerText();
      assert.match(text, /帳號資訊/);
      assert.match(text, /Email: alice@example\.com/);
      assert.match(text, /角色: 使用者/);
      assert.match(text, /登入方式: 密碼/);
      assert.match(text, /記憶數量: 共 \d+ 個/);
      const [tab] = await Promise.all([ctx.waitForEvent("page"), dialog.locator(".monaco-button", { hasText: "開啟帳號頁" }).click()]);
      await tab.waitForLoadState();
      assert.equal(tab.url(), `${BASE}/account`);
      assert.equal(page.url(), `${BASE}/edit`);
      await tab.close();

      // English command titles stay discoverable
      await page.keyboard.press("F1");
      await page.keyboard.type("Memory: Change Memory Mode");
      await picks.filter({ hasText: "記憶: 變更分工模式" }).first().waitFor();
      await page.keyboard.press("Escape");

      // 登出 → same tab lands on /login
      await pane("快速操作").locator(".monaco-list-row", { hasText: "登出" }).click();
      await dialog.waitFor();
      await dialog.locator(".monaco-button", { hasText: "登出" }).first().click();
      await page.waitForURL(`${BASE}/login?next=/edit`, { timeout: 20_000 });
      assert.deepEqual(errors, [], "no page errors");
    } finally {
      await client.close().catch(() => {});
      await browser.close();
    }
  });
});
