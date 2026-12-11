#!/usr/bin/env node
// End-to-end tests for accounts, login and the MCP OAuth flow, against real `wrangler dev`
// (local workerd, local D1 + KV) and a fake GitHub / Google provider started here.
//
// Sign-in is GitHub / Google only, with open registration. There is no HTTP backdoor; the
// admin is created by the real bootstrap rule (first GitHub login ADMIN_LOGIN).

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { startFakeProvider } from "./fake-provider.mjs";
import { Browser, TEST_SESSION_SECRET, fakeProviderConfig, inputValue, migrate, oauthLogin, providerVars, startWrangler, stop, workDir } from "./lib.mjs";

const PORT = 8921;
const FAKE_PORT = 8923;
const PROD_PORT = 8922;
const BASE = `http://127.0.0.1:${PORT}`;
const RESOURCE = `${BASE}/mcp`;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;
const CLIENT_REDIRECT = "http://127.0.0.1:9999/callback";
const ADMIN_LOGIN = "e2e-Admin";
const MAX_MEMORIES = 4;

const b64url = (b) => Buffer.from(b).toString("base64url");

const work = workDir();
const persist = join(work, "state");
migrate(persist);

let w;
let fake;

before(async () => {
  fake = await startFakeProvider(fakeProviderConfig(FAKE_PORT, BASE));
  w = await startWrangler({
    port: PORT,
    persist,
    vars: {
      MCP_RESOURCE: RESOURCE,
      DEV_AUTH: 0,
      SESSION_SECRET: TEST_SESSION_SECRET,
      ADMIN_GITHUB_LOGIN: ADMIN_LOGIN,
      MAX_MEMORIES_PER_USER: MAX_MEMORIES,
      ...providerVars(FAKE),
    },
  });
});

after(async () => {
  await stop(w);
  await fake?.close();
  rmSync(work, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// helpers

const githubLogin = (browser, user, next = "/account") => oauthLogin(browser, BASE, fake, "github", user, next);
const googleLogin = (browser, user, next = "/account") => oauthLogin(browser, BASE, fake, "google", user, next);
async function csrfOf(browser, path) {
  const r = await browser.go(`${BASE}${path}`);
  return { csrf: inputValue(r.text, "csrf"), page: r };
}
async function registerClient(name = "e2e client") {
  const r = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [CLIENT_REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(r.status, 201, await r.clone().text());
  return r.json();
}
function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}
function authorizeUrl(clientId, challenge, state) {
  const u = new URL(`${BASE}/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", CLIENT_REDIRECT);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", state);
  u.searchParams.set("scope", "memory");
  u.searchParams.set("resource", RESOURCE);
  return u.toString();
}
async function tokenRequest(form) {
  const r = await fetch(`${BASE}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  return { status: r.status, body: await r.json() };
}
async function mcpClient(token) {
  const client = new Client({ name: "e2e-oauth", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const callText = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return r.content.map((c) => c.text).join("\n");
};
const callTool = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
};
/** Full MCP OAuth flow for an already signed-in browser → { access_token, refresh_token, client_id }. */
async function mcpTokenFor(browser) {
  const reg = await registerClient("token helper");
  const { verifier, challenge } = pkce();
  let r = await browser.go(authorizeUrl(reg.client_id, challenge, "h"));
  r = await browser.go(`${BASE}/authorize`, { method: "POST", form: { csrf: inputValue(r.text, "csrf"), handle: inputValue(r.text, "handle"), decision: "approve" } }, [CLIENT_REDIRECT]);
  assert.ok(r.stopped, `expected redirect to client, got ${r.url}`);
  const code = new URL(r.url).searchParams.get("code");
  const tok = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CLIENT_REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: RESOURCE });
  assert.equal(tok.status, 200, JSON.stringify(tok.body));
  return { ...tok.body, client_id: reg.client_id };
}
async function rawMcp(token) {
  return fetch(RESOURCE, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}
/** Call the file API as a signed-in browser. */
async function api(b, method, path, body) {
  const h = { cookie: [...b.jar(BASE)].map(([k, v]) => `${k}=${v}`).join("; ") };
  if (method !== "GET") h["x-requested-with"] = "memory-editor";
  if (body !== undefined) h["content-type"] = "application/json";
  return fetch(`${BASE}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
}
function memoryFile(name, body = `Body of ${name}.`) {
  return `---\nname: ${name}\ndescription: Description of ${name}\nmetadata:\n  type: user\n---\n\n${body}\n`;
}
const note = (name, body = `Body of ${name}.`) => ({ scope: "global", name, type: "reference", description: `About ${name}`, body, source: "code-cli" });

const ADMIN = { id: 5554735, login: "E2E-ADMIN", name: "The Admin", email: "admin@example.com" };
const MALLORY = { id: 777001, login: "mallory", name: "Mallory", email: "mallory@example.com" };
const ALICE_GOOGLE = { sub: "g-alice", email: "alice@example.com", email_verified: true, name: "Alice G" };

// ---------------------------------------------------------------------------

describe("e2e auth: discovery and protected /mcp", () => {
  it("/mcp without a token → 401 with resource metadata pointer", async () => {
    const r = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(r.status, 401);
    const wa = r.headers.get("www-authenticate") ?? "";
    assert.match(wa, /^Bearer /);
    assert.match(wa, new RegExp(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`));
    assert.match(wa, /scope="memory"/);
  });

  it("garbage bearer token → 401 invalid_token", async () => {
    const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: "Bearer a:b:c", "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") ?? "", /invalid_token/);
  });

  it("protected resource + authorization server metadata", async () => {
    const pr = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(pr.resource, RESOURCE);
    assert.deepEqual(pr.authorization_servers, [BASE]);
    const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.issuer, BASE);
    assert.equal(as.authorization_endpoint, `${BASE}/authorize`);
    assert.equal(as.token_endpoint, `${BASE}/token`);
    assert.equal(as.registration_endpoint, `${BASE}/register`);
    assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
    assert.ok(as.token_endpoint_auth_methods_supported.includes("none"));
    assert.ok(as.scopes_supported.includes("offline_access"));
    assert.ok(as.grant_types_supported.includes("refresh_token"));
  });

  it("DCR accepts claude.ai's callback and a loopback callback", async () => {
    const r = await fetch(`${BASE}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "claude.ai", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" }),
    });
    assert.equal(r.status, 201);
    assert.ok((await r.json()).client_id);
    const c = await registerClient();
    assert.ok(c.client_id);
  });

  it("login page: security headers, only GitHub / Google buttons, no password form", async () => {
    const r = await fetch(`${BASE}/login`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    const html = await r.text();
    assert.match(html, /登入 Claude 記憶/);
    assert.match(html, /href="\/auth\/github\/start\?next=%2Faccount"[^>]*>使用 GitHub 登入/);
    assert.match(html, /href="\/auth\/google\/start\?next=%2Faccount"[^>]*>使用 Google 登入/);
    assert.match(html, /第一次登入會自動建立帳號/);
    assert.doesNotMatch(html, /<form|type="password"|name="email"|密碼|邀請|\/signup/);
  });

  it("password and invite routes are gone", async () => {
    const form = { "content-type": "application/x-www-form-urlencoded" };
    assert.equal((await fetch(`${BASE}/login`, { method: "POST", headers: form, body: "email=a%40b.c&password=x" })).status, 405);
    for (const path of ["/signup", "/account/password", "/account/invites"]) {
      assert.equal((await fetch(`${BASE}${path}`)).status, 404, `GET ${path}`);
      assert.equal((await fetch(`${BASE}${path}`, { method: "POST", headers: form, body: "x=1" })).status, 404, `POST ${path}`);
    }
    assert.equal((await fetch(`${BASE}/account/delete`)).status, 405);
  });
});

describe("e2e auth: accounts", () => {
  const admin = new Browser();

  it("first GitHub login matching ADMIN_GITHUB_LOGIN (case-insensitive) creates the admin account", async () => {
    const r = await githubLogin(admin, ADMIN);
    assert.equal(r.res.status, 200, r.text);
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /\(管理員\)/);
    assert.match(r.text, /<h2>使用者<\/h2>/);
    assert.doesNotMatch(r.text, /邀請碼|密碼/);
    assert.match(r.text, new RegExp(`用量: 0 / ${MAX_MEMORIES} 條記憶`));
    assert.ok(fake.state.requests.includes("POST /gh/token"));
  });

  it("a second account with the same GitHub login (different id) is created, but not as admin", async () => {
    const r = await githubLogin(new Browser(), { id: 99999, login: "e2e-admin", name: "Impostor", email: "x@example.com" });
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /Impostor/);
    assert.doesNotMatch(r.text, /\(管理員\)/);
    assert.doesNotMatch(r.text, /<h2>使用者<\/h2>/);
  });

  it("an unknown GitHub user's first login creates an account directly; the next login signs in to it", async () => {
    const b = new Browser();
    let r = await githubLogin(b, MALLORY);
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /Mallory/);
    assert.ok(b.cookie(BASE, "__Host-session"));
    r = await githubLogin(new Browser(), MALLORY);
    assert.equal(new URL(r.url).pathname, "/account");
    const list = await admin.go(`${BASE}/account`);
    assert.equal(list.text.match(/<td>Mallory<\/td>/g)?.length, 1);
  });

  it("logout; a replayed session cookie is rejected afterwards", async () => {
    const b = new Browser();
    await githubLogin(b, MALLORY);
    const cookie = b.cookie(BASE, "__Host-session");
    const { csrf } = await csrfOf(b, "/account");
    let r = await b.go(`${BASE}/logout`, { method: "POST", form: { csrf } });
    assert.equal(new URL(r.url).pathname, "/login");
    r = await b.go(`${BASE}/account`);
    assert.equal(new URL(r.url).pathname, "/login");
    const replay = await fetch(`${BASE}/account`, { headers: { cookie: `__Host-session=${cookie}` }, redirect: "manual" });
    assert.equal(replay.status, 302);
  });

  it("Google login: unverified email, wrong nonce and wrong audience are rejected", async () => {
    let r = await googleLogin(new Browser(), { sub: "g-1", email: "g1@example.com", email_verified: false, name: "G1" });
    assert.equal(r.res.status, 502);
    assert.match(r.text, /email 尚未驗證/);
    r = await googleLogin(new Browser(), { sub: "g-1", email: "g1@example.com", email_verified: true, badNonce: true });
    assert.equal(r.res.status, 502);
    assert.match(r.text, /nonce/);
    r = await googleLogin(new Browser(), { sub: "g-1", email: "g1@example.com", email_verified: true, badAud: true });
    assert.equal(r.res.status, 502);
    assert.match(r.text, /audience/);
  });

  it("Google login with an email equal to an existing account's is NOT auto-linked", async () => {
    const b = new Browser();
    const r = await googleLogin(b, { sub: "g-mallory", email: MALLORY.email, email_verified: true, name: "Mallory G" });
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /Mallory G/);
    assert.match(r.text, /<td>Google<\/td>/);
    assert.doesNotMatch(r.text, /<td>GitHub<\/td>/);
    assert.doesNotMatch(r.text, /<td>mallory<\/td>/);
  });

  it("callback with a state that does not match the cookie is refused", async () => {
    const b = new Browser();
    fake.state.github = MALLORY;
    const start = await b.request(`${BASE}/auth/github/start`);
    const loc = new URL(start.headers.get("location"));
    const cb = await new Browser().go(`${BASE}/auth/github/callback?code=x&state=${loc.searchParams.get("state")}`);
    assert.equal(cb.res.status, 400);
    assert.match(cb.text, /登入請求無效/);
  });

  it("link GitHub to a Google account, then sign in with either; someone else's identity is refused", async () => {
    const b = new Browser();
    await googleLogin(b, ALICE_GOOGLE);
    let { csrf } = await csrfOf(b, "/account");
    const aliceGh = { id: 424242, login: "alice-gh", name: "Alice GH", email: ALICE_GOOGLE.email };
    fake.state.github = aliceGh;
    let r = await b.go(`${BASE}/auth/github/link`, { method: "POST", form: { csrf } });
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /已綁定新的登入方式/);
    assert.match(r.text, /alice-gh/);

    r = await githubLogin(new Browser(), aliceGh);
    assert.match(r.text, /Alice G/);
    assert.match(r.text, /<td>Google<\/td>/);

    ({ csrf } = await csrfOf(b, "/account"));
    fake.state.github = { id: 434343, login: "alice-second", name: "Alice 2", email: ALICE_GOOGLE.email };
    r = await b.go(`${BASE}/auth/github/link`, { method: "POST", form: { csrf } });
    assert.match(r.text, /這個帳號已經綁定了同類型的登入方式/);

    // Linking an identity that belongs to another account is refused (no merge).
    const g = new Browser();
    await githubLogin(g, { id: 515151, login: "gh-only", name: "GH Only", email: "gho@example.com" });
    ({ csrf } = await csrfOf(g, "/account"));
    fake.state.google = ALICE_GOOGLE;
    r = await g.go(`${BASE}/auth/google/link`, { method: "POST", form: { csrf } });
    assert.match(r.text, /已經綁定到另一個帳號/);
  });

  it("admin sees all users", async () => {
    const r = await admin.go(`${BASE}/account`);
    assert.match(r.text, /<h2>使用者<\/h2>/);
    for (const n of ["Mallory", "Mallory G", "Alice G", "Impostor"]) assert.match(r.text, new RegExp(`<td>${n}</td>`));
  });
});

describe("e2e auth: MCP OAuth flow", () => {
  let client;
  after(async () => {
    await client?.close().catch(() => {});
  });

  it("DCR → /authorize → GitHub login → consent → code → token → tools/list", async () => {
    const reg = await registerClient("E2E MCP <client>");
    const { verifier, challenge } = pkce();
    const b = new Browser();

    // Not signed in: /authorize sends the browser to /login with next=/authorize?...
    let r = await b.go(authorizeUrl(reg.client_id, challenge, "st-1"));
    assert.equal(new URL(r.url).pathname, "/login");
    assert.match(r.text, /會再請你確認/);
    assert.match(r.text, /使用 GitHub 登入/);
    const next = new URL(r.url).searchParams.get("next");
    assert.ok(next.startsWith("/authorize?"), next);

    // The login button carries next=/authorize?…; GitHub login (open registration) returns there.
    r = await githubLogin(b, { id: 880001, login: "oauth-user", name: "OAuth User", email: "oauth@example.com" }, next);
    assert.equal(new URL(r.url).pathname, "/authorize");
    assert.match(r.text, /允許 E2E MCP &#60;client&#62; 存取你的記憶/);
    assert.match(r.text, /127\.0\.0\.1/);
    assert.match(r.text, /localhost/);
    assert.equal(r.res.headers.get("x-frame-options"), "DENY");

    // Consent POST without CSRF is refused.
    const handle = inputValue(r.text, "handle");
    const bad = await b.request(`${BASE}/authorize`, { method: "POST", form: { handle, decision: "approve" } });
    assert.equal(bad.status, 403);

    r = await b.go(`${BASE}/authorize`, { method: "POST", form: { csrf: inputValue(r.text, "csrf"), handle, decision: "approve", remember: "1" } }, [CLIENT_REDIRECT]);
    assert.ok(r.stopped, `expected redirect to client, got ${r.url}`);
    const cb = new URL(r.url);
    assert.equal(cb.searchParams.get("state"), "st-1");
    assert.equal(cb.searchParams.get("iss"), BASE);
    const code = cb.searchParams.get("code");
    assert.ok(code);

    const wrong = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CLIENT_REDIRECT, client_id: reg.client_id, code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier" });
    assert.equal(wrong.status, 400);

    // A failed PKCE check does not consume the code; the right verifier still works once.
    const tok = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CLIENT_REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: RESOURCE });
    assert.equal(tok.status, 200, JSON.stringify(tok.body));
    assert.ok(tok.body.access_token);
    assert.ok(tok.body.refresh_token);
    assert.equal(tok.body.token_type.toLowerCase(), "bearer");

    client = await mcpClient(tok.body.access_token);
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "remember"));
    let text = await callText(client, "remember", { scope: "global", name: "oauth-e2e", type: "reference", description: "OAuth e2e marker", body: "Written through an OAuth token.", source: "code-cli" });
    assert.match(text, /Created global\/oauth-e2e\.md/);

    // Refresh token grant → new access token works for the same user.
    const ref = await tokenRequest({ grant_type: "refresh_token", refresh_token: tok.body.refresh_token, client_id: reg.client_id });
    assert.equal(ref.status, 200, JSON.stringify(ref.body));
    const c2 = await mcpClient(ref.body.access_token);
    text = await callText(c2, "recall", { names: ["oauth-e2e"] });
    assert.match(text, /Written through an OAuth token/);
    await c2.close();

    // Remembered consent: a second authorization goes straight back to the client.
    const p2 = pkce();
    r = await b.go(authorizeUrl(reg.client_id, p2.challenge, "st-2"), {}, [CLIENT_REDIRECT]);
    assert.ok(r.stopped, `expected remembered consent, got ${r.url}`);
    assert.equal(new URL(r.url).searchParams.get("state"), "st-2");

    // Replaying the first code fails and revokes that grant (and its tokens).
    const replay = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CLIENT_REDIRECT, client_id: reg.client_id, code_verifier: verifier });
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "invalid_grant");
    const revoked = await fetch(RESOURCE, { method: "POST", headers: { authorization: `Bearer ${ref.body.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(revoked.status, 401);
  });

  it("memories are isolated per account", async () => {
    const reg = await registerClient("isolation");
    const { verifier, challenge } = pkce();
    const b = new Browser();
    let r = await githubLogin(b, MALLORY, "/account");
    r = await b.go(authorizeUrl(reg.client_id, challenge, "iso"));
    r = await b.go(`${BASE}/authorize`, { method: "POST", form: { csrf: inputValue(r.text, "csrf"), handle: inputValue(r.text, "handle"), decision: "approve" } }, [CLIENT_REDIRECT]);
    const code = new URL(r.url).searchParams.get("code");
    const tok = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CLIENT_REDIRECT, client_id: reg.client_id, code_verifier: verifier });
    const c = await mcpClient(tok.body.access_token);
    const text = await callText(c, "recall", { names: ["oauth-e2e"] });
    assert.match(text, /found 0/);
    await c.close();
  });

  it("deny → access_denied back to the client", async () => {
    const reg = await registerClient("deny");
    const { challenge } = pkce();
    const b = new Browser();
    await githubLogin(b, MALLORY);
    let r = await b.go(authorizeUrl(reg.client_id, challenge, "st-deny"));
    r = await b.go(`${BASE}/authorize`, { method: "POST", form: { csrf: inputValue(r.text, "csrf"), handle: inputValue(r.text, "handle"), decision: "deny" } }, [CLIENT_REDIRECT]);
    assert.ok(r.stopped);
    assert.equal(new URL(r.url).searchParams.get("error"), "access_denied");
    assert.equal(new URL(r.url).searchParams.get("state"), "st-deny");
  });

  it("unregistered redirect_uri is rendered locally, never redirected", async () => {
    const reg = await registerClient("bad-redirect");
    const { challenge } = pkce();
    const u = new URL(authorizeUrl(reg.client_id, challenge, "x"));
    u.searchParams.set("redirect_uri", "https://evil.example.com/cb");
    const r = await new Browser().go(u.toString(), {}, ["https://evil.example.com"]);
    assert.equal(r.stopped, false);
    assert.equal(r.res.status, 400);
  });
});

describe("e2e auth: quotas", () => {
  it(`MAX_MEMORIES_PER_USER=${MAX_MEMORIES}: MCP remember / import and the file API refuse new memories`, async () => {
    const b = new Browser();
    await githubLogin(b, { id: 660001, login: "quota-user", name: "Quota User", email: "q@example.com" });
    const tok = await mcpTokenFor(b);
    const c = await mcpClient(tok.access_token);
    try {
      for (let i = 0; i < MAX_MEMORIES; i++) assert.match(await callText(c, "remember", note(`q-${i}`)), /Created/);
      let r = await callTool(c, "remember", note("q-extra"));
      assert.equal(r.isError, true);
      assert.match(r.text, /quota: 已達每個帳號的記憶數量上限 \(4 條\)/);
      // updating an existing memory still works
      assert.match(await callText(c, "remember", note("q-0", "Updated.")), /Updated/);
      r = await callTool(c, "import_memory_files", { scope: "global", files: [{ filename: "q-imp.md", content: memoryFile("q-imp") }] });
      assert.match(r.text, /q-imp\.md: invalid — quota: 已達/);
      const put = await api(b, "PUT", "/api/fs/write?path=global/q-web.md&create=1&overwrite=1", { content: memoryFile("q-web") });
      assert.equal(put.status, 413);
      assert.match((await put.json()).message, /記憶數量上限/);
      const acct = await b.go(`${BASE}/account`);
      assert.match(acct.text, /用量: 4 \/ 4 條記憶/);
    } finally {
      await c.close();
    }
  });
});

describe("e2e auth: danger zone on /account", () => {
  it("清除全部歷史: needs the typed confirmation; removes versions and forgotten memories, keeps current files", async () => {
    const b = new Browser();
    await githubLogin(b, { id: 670001, login: "purge-user", name: "Purge User", email: "p@example.com" });
    const tok = await mcpTokenFor(b);
    const c = await mcpClient(tok.access_token);
    try {
      await callText(c, "remember", note("keep", "first"));
      await callText(c, "remember", note("keep", "second"));
      await callText(c, "remember", note("gone"));
      await callText(c, "forget", { scope: "global", name: "gone", reason: "test" });
      let v = await (await api(b, "GET", "/api/fs/versions?path=global/keep.md")).json();
      assert.deepEqual(v.versions.map((x) => x.version), [2, 1]);

      let { csrf, page } = await csrfOf(b, "/account");
      assert.match(page.text, /id="danger"/);
      assert.match(page.text, /請輸入「清除歷史」確認/);
      let r = await b.go(`${BASE}/account/purge-history`, { method: "POST", form: { csrf, confirm: "清除" } });
      assert.equal(r.res.status, 400);
      assert.match(r.text, /沒有執行: 請在確認欄輸入「清除歷史」/);
      r = await b.go(`${BASE}/account/purge-history`, { method: "POST", form: { confirm: "清除歷史" } });
      assert.equal(r.res.status, 403);
      v = await (await api(b, "GET", "/api/fs/versions?path=global/keep.md")).json();
      assert.equal(v.versions.length, 2, "nothing purged yet");

      r = await b.go(`${BASE}/account/purge-history`, { method: "POST", form: { csrf, confirm: "清除歷史" } });
      assert.equal(r.res.status, 200, r.text);
      assert.match(r.text, /已清除全部歷史/);
      assert.match(r.text, /刪除了 \d+ 個舊版本/);
      assert.match(r.text, /刪除了 1 個已刪除的檔案/);

      v = await (await api(b, "GET", "/api/fs/versions?path=global/keep.md")).json();
      assert.deepEqual(v.versions.map((x) => [x.version, x.current]), [[2, true]], "no older versions left");
      const restore = await api(b, "POST", "/api/fs/restore", { path: "global/keep.md", version: 1 });
      assert.equal(restore.status, 404);
      assert.match(await (await api(b, "GET", "/api/fs/read?path=global/keep.md")).text(), /second/);
      // the forgotten memory is gone for good: no versions left to restore
      const gone = await api(b, "GET", "/api/fs/versions?path=global/gone.md");
      if (gone.status === 200) assert.deepEqual((await gone.json()).versions, []);
      else assert.equal(gone.status, 404);
      assert.match(await callText(c, "recall", { names: ["keep"] }), /second/);
    } finally {
      await c.close();
    }
  });

  it("重置記憶: removes all memories; the same OAuth token keeps working with an empty memory", async () => {
    const b = new Browser();
    await githubLogin(b, { id: 670002, login: "reset-user", name: "Reset User", email: "r@example.com" });
    const tok = await mcpTokenFor(b);
    const c = await mcpClient(tok.access_token);
    try {
      await callText(c, "remember", note("reset-a"));
      await callText(c, "remember", { ...note("reset-b"), scope: "some-repo", type: "project", why: "w", how_to_apply: "h" });
      assert.match(await callText(c, "get_index", { environment: "code-cli" }), /reset-a/);
      const { csrf } = await csrfOf(b, "/account");
      let r = await b.go(`${BASE}/account/reset-memories`, { method: "POST", form: { csrf, confirm: "刪除帳號" } });
      assert.equal(r.res.status, 400);
      assert.match(await callText(c, "get_index", { environment: "code-cli" }), /reset-a/);
      r = await b.go(`${BASE}/account/reset-memories`, { method: "POST", form: { csrf, confirm: "重置記憶" } });
      assert.equal(r.res.status, 200, r.text);
      assert.match(r.text, /已重置記憶/);
      assert.match(r.text, /刪除了 2 條記憶/);

      const idx = await callText(c, "get_index", { environment: "code-cli", scope: "some-repo" });
      assert.doesNotMatch(idx, /reset-a|reset-b/);
      assert.match(idx, /no memories yet/);
      assert.doesNotMatch(await callText(c, "list_scopes"), /some-repo/);
      assert.deepEqual((await (await api(b, "GET", "/api/fs/list?path=global")).json()).entries, []);
      // still signed in, still able to write
      assert.equal(new URL((await b.go(`${BASE}/account`)).url).pathname, "/account");
      assert.match(await callText(c, "remember", note("after-reset")), /Created global\/after-reset\.md \(version 1\)/);
    } finally {
      await c.close();
    }
  });

  it("刪除帳號: deletes the account, revokes OAuth tokens, logs out; other accounts are untouched", async () => {
    const victimUser = { id: 690001, login: "victim", name: "Victim", email: "v@example.com" };
    const b = new Browser();
    await githubLogin(b, victimUser);
    const tok = await mcpTokenFor(b);
    const c = await mcpClient(tok.access_token);
    await callText(c, "remember", note("victim-note"));
    await c.close();

    const other = new Browser();
    await githubLogin(other, { id: 690002, login: "bystander", name: "Bystander", email: "by@example.com" });
    const otherTok = await mcpTokenFor(other);
    const oc = await mcpClient(otherTok.access_token);
    await callText(oc, "remember", note("bystander-note"));

    try {
      const { csrf, page } = await csrfOf(b, "/account");
      assert.match(page.text, /刪除後無法復原/);
      assert.match(page.text, /請輸入「刪除帳號」確認/);
      let r = await b.go(`${BASE}/account/delete`, { method: "POST", form: { csrf, confirm: "Victim" } });
      assert.equal(r.res.status, 400);
      assert.equal((await rawMcp(tok.access_token)).status, 200, "nothing deleted after a wrong confirmation");

      r = await b.go(`${BASE}/account/delete`, { method: "POST", form: { csrf, confirm: "刪除帳號" } });
      assert.equal(r.res.status, 200, r.text);
      assert.match(r.text, /帳號已刪除/);
      assert.equal(b.cookie(BASE, "__Host-session"), undefined, "session cookie cleared");
      assert.equal(new URL((await b.go(`${BASE}/account`)).url).pathname, "/login");

      // OAuth grant revoked: access token → 401, refresh token → invalid_grant
      assert.equal((await rawMcp(tok.access_token)).status, 401);
      const ref = await tokenRequest({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: tok.client_id });
      assert.equal(ref.status, 400);
      assert.equal(ref.body.error, "invalid_grant");

      // the other account is untouched
      assert.match(await callText(oc, "recall", { names: ["bystander-note"] }), /Body of bystander-note/);
      assert.equal(new URL((await other.go(`${BASE}/account`)).url).pathname, "/account");

      // signing in again with the same GitHub account starts a new, empty account
      const again = new Browser();
      r = await githubLogin(again, victimUser);
      assert.equal(new URL(r.url).pathname, "/account");
      assert.match(r.text, /用量: 0 \//);
      const t2 = await mcpTokenFor(again);
      const c2 = await mcpClient(t2.access_token);
      assert.match(await callText(c2, "recall", { names: ["victim-note"] }), /found 0/);
      await c2.close();
    } finally {
      await oc.close();
    }
  });
});

describe("e2e auth: production hostname, GitHub-only configuration", () => {
  let prod;
  before(async () => {
    // Requests presented as https://memory.cojad.com with DEV_AUTH=1 in the env:
    // DEV_AUTH must be ignored because the hostname is not localhost. Only GitHub is set up:
    // GOOGLE_CLIENT_ID is empty (a Google secret alone does not enable Google).
    prod = await startWrangler({
      port: PROD_PORT,
      persist,
      host: "memory.cojad.com",
      vars: { DEV_AUTH: 1, SESSION_SECRET: TEST_SESSION_SECRET, GH_OAUTH_CLIENT_SECRET: "x", GOOGLE_CLIENT_ID: "", GOOGLE_OAUTH_CLIENT_SECRET: "y" },
    });
  });
  after(async () => {
    await stop(prod);
  });

  it("DEV_AUTH is ignored for a non-localhost host; /mcp → 401 with production metadata", async () => {
    const r = await fetch(`${prod.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
    });
    assert.equal(r.status, 401);
    // wrangler dev rewrites the upstream origin in response headers back to the local URL,
    // so the header may show either; the metadata bodies below are not rewritten.
    assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata="(https:\/\/memory\.cojad\.com|http:\/\/127\.0\.0\.1:8922)\/\.well-known\/oauth-protected-resource\/mcp"/);
    const pr = await (await fetch(`${prod.base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(pr.resource, "https://memory.cojad.com/mcp");
    assert.deepEqual(pr.authorization_servers, ["https://memory.cojad.com"]);
    const as = await (await fetch(`${prod.base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.issuer, "https://memory.cojad.com");
    assert.equal(as.registration_endpoint, "https://memory.cojad.com/register");
    const login = await fetch(`${prod.base}/login`);
    assert.match(login.headers.get("strict-transport-security") ?? "", /max-age=/);
  });

  it("Google is hidden and refused when GOOGLE_CLIENT_ID is missing; GitHub is offered", async () => {
    const html = await (await fetch(`${prod.base}/login`)).text();
    assert.match(html, /使用 GitHub 登入/);
    assert.doesNotMatch(html, /Google/);
    const r = await fetch(`${prod.base}/auth/google/start`, { redirect: "manual" });
    assert.equal(r.status, 503);
    const gh = await fetch(`${prod.base}/auth/github/start`, { redirect: "manual" });
    assert.equal(gh.status, 302);
    assert.match(gh.headers.get("location") ?? "", /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  });
});
