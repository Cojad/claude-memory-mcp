#!/usr/bin/env node
// End-to-end tests for accounts, login and the MCP OAuth flow, against real `wrangler dev`
// (local workerd, local D1 + KV) and a fake GitHub / Google provider started here.
//
// Seeding: invite codes are inserted directly into the local D1 before wrangler starts.
// There is no HTTP backdoor; the admin is created by the real bootstrap rule (first GitHub
// login "Cojad").

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { startFakeProvider } from "./fake-provider.mjs";
import { Browser, TEST_SESSION_SECRET, inputValue, migrate, seedInvites, startWrangler, stop, workDir } from "./lib.mjs";

const PORT = 8921;
const FAKE_PORT = 8923;
const PROD_PORT = 8922;
const BASE = `http://127.0.0.1:${PORT}`;
const RESOURCE = `${BASE}/mcp`;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;
const CLIENT_REDIRECT = "http://127.0.0.1:9999/callback";
const GITHUB_CLIENT_ID = "Ov23lil7JWnC0ZLznlYg";
const GOOGLE_CLIENT_ID = "1034944724929-fqeirdrt79eb19ugjmi35987us8jmpo0.apps.googleusercontent.com";

const INVITES = { mallory: "seed-invite-mallory-0001", google: "seed-invite-google-0002", spare: "seed-invite-spare-0003" };
const b64url = (b) => Buffer.from(b).toString("base64url");

const work = workDir();
const persist = join(work, "state");
migrate(persist);
seedInvites(persist, Object.values(INVITES));

let w;
let fake;

before(async () => {
  fake = await startFakeProvider({
    port: FAKE_PORT,
    github: { clientId: GITHUB_CLIENT_ID, clientSecret: "e2e-gh-secret", redirectUri: `${BASE}/auth/github/callback` },
    google: { clientId: GOOGLE_CLIENT_ID, clientSecret: "e2e-google-secret", redirectUri: `${BASE}/auth/google/callback` },
  });
  w = await startWrangler({
    port: PORT,
    persist,
    vars: {
      MCP_RESOURCE: RESOURCE,
      DEV_AUTH: 0,
      SESSION_SECRET: TEST_SESSION_SECRET,
      GH_OAUTH_CLIENT_SECRET: "e2e-gh-secret",
      GOOGLE_OAUTH_CLIENT_SECRET: "e2e-google-secret",
      GITHUB_AUTHORIZE_URL: `${FAKE}/gh/authorize`,
      GITHUB_TOKEN_URL: `${FAKE}/gh/token`,
      GITHUB_API_URL: `${FAKE}/gh/api`,
      GOOGLE_AUTHORIZE_URL: `${FAKE}/google/auth`,
      GOOGLE_TOKEN_URL: `${FAKE}/google/token`,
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

async function githubLogin(browser, user, next = "/account") {
  fake.state.github = user;
  return browser.go(`${BASE}/auth/github/start?next=${encodeURIComponent(next)}`);
}
async function googleLogin(browser, user, next = "/account") {
  fake.state.google = user;
  return browser.go(`${BASE}/auth/google/start?next=${encodeURIComponent(next)}`);
}
async function csrfOf(browser, path) {
  const r = await browser.go(`${BASE}${path}`);
  return { csrf: inputValue(r.text, "csrf"), page: r };
}
async function passwordLogin(browser, email, password, next = "/account") {
  const { csrf } = await csrfOf(browser, `/login?next=${encodeURIComponent(next)}`);
  return browser.go(`${BASE}/login`, { method: "POST", form: { csrf, next, email, password } });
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

const ADMIN = { id: 5554735, login: "cojad", name: "Cojad", email: "cojad@example.com" };
const MALLORY = { id: 777001, login: "mallory", name: "Mallory", email: "mallory@example.com" };
const PW_EMAIL = "alice@example.com";
const PW_PASSWORD = "correct horse battery";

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

  it("login page has security headers; POST without CSRF token is refused", async () => {
    const r = await fetch(`${BASE}/login`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    const html = await r.text();
    assert.match(html, /登入 Claude 記憶/);
    assert.match(html, /使用 GitHub 登入/);
    assert.match(html, /使用 Google 登入/);
    const b = new Browser();
    const post = await b.request(`${BASE}/login`, { method: "POST", form: { email: "x@example.com", password: "whatever-pass" } });
    assert.equal(post.status, 403);
  });
});

describe("e2e auth: accounts", () => {
  const admin = new Browser();
  let adminInvite;

  it("first GitHub login as Cojad (case-insensitive) becomes admin", async () => {
    const r = await githubLogin(admin, ADMIN);
    assert.equal(r.res.status, 200, r.text);
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /\(管理員\)/);
    assert.match(r.text, /產生邀請碼/);
    assert.ok(fake.state.requests.includes("POST /gh/token"));
  });

  it("a second account with GitHub login 'Cojad' (different id) is not made admin", async () => {
    const b = new Browser();
    const r = await githubLogin(b, { id: 99999, login: "COJAD", name: "Impostor", email: "x@example.com" });
    assert.equal(new URL(r.url).pathname, "/signup");
    assert.match(r.text, /邀請碼/);
  });

  it("admin creates an invite (shown once)", async () => {
    const { csrf } = await csrfOf(admin, "/account");
    const r = await admin.go(`${BASE}/account/invites`, { method: "POST", form: { csrf } });
    assert.equal(r.res.status, 200);
    const m = /<code class="code">([A-Za-z0-9_-]{20,})<\/code>/.exec(r.text);
    assert.ok(m, "invite code shown");
    adminInvite = m[1];
    const again = await admin.go(`${BASE}/account`);
    assert.doesNotMatch(again.text, new RegExp(adminInvite));
    assert.match(again.text, /未使用/);
  });

  it("non-admin cannot create invites", async () => {
    const b = new Browser();
    await googleLogin(b, { sub: "g-temp", email: "temp@example.com", email_verified: true, name: "Temp" });
    // not signed up (no invite yet) → no session; posting is refused / redirected
    const { csrf } = await csrfOf(b, "/login");
    const r = await b.request(`${BASE}/account/invites`, { method: "POST", form: { csrf } });
    assert.equal(r.status, 303);
    assert.match(r.headers.get("location"), /^\/login/);
  });

  it("password sign-up requires a valid invite", async () => {
    const b = new Browser();
    let { csrf } = await csrfOf(b, "/signup");
    let r = await b.go(`${BASE}/signup`, { method: "POST", form: { csrf, kind: "password", invite: "wrong-code", email: PW_EMAIL, password: PW_PASSWORD, password2: PW_PASSWORD } });
    assert.equal(r.res.status, 400);
    assert.match(r.text, /邀請碼無效/);
    ({ csrf } = await csrfOf(b, "/signup"));
    r = await b.go(`${BASE}/signup`, { method: "POST", form: { csrf, kind: "password", invite: adminInvite, email: PW_EMAIL, password: "short", password2: "short" } });
    assert.equal(r.res.status, 400);
    assert.match(r.text, /至少需要 10/);
    r = await b.go(`${BASE}/signup`, { method: "POST", form: { csrf, kind: "password", invite: adminInvite, email: PW_EMAIL, password: PW_PASSWORD, password2: PW_PASSWORD } });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /alice@example\.com/);
    assert.doesNotMatch(r.text, /\(管理員\)/);
  });

  it("an invite works only once", async () => {
    const b = new Browser();
    const { csrf } = await csrfOf(b, "/signup");
    const r = await b.go(`${BASE}/signup`, { method: "POST", form: { csrf, kind: "password", invite: adminInvite, email: "bob@example.com", password: PW_PASSWORD, password2: PW_PASSWORD } });
    assert.equal(r.res.status, 400);
    assert.match(r.text, /邀請碼無效/);
  });

  it("password login, wrong password, logout", async () => {
    const b = new Browser();
    let r = await passwordLogin(b, PW_EMAIL, "wrong password!!");
    assert.equal(r.res.status, 401);
    assert.match(r.text, /Email 或密碼錯誤/);
    r = await passwordLogin(b, "ALICE@example.com", PW_PASSWORD);
    assert.equal(new URL(r.url).pathname, "/account");
    assert.ok(b.cookie(BASE, "__Host-session"));
    const { csrf } = await csrfOf(b, "/account");
    r = await b.go(`${BASE}/logout`, { method: "POST", form: { csrf } });
    assert.equal(new URL(r.url).pathname, "/login");
    r = await b.go(`${BASE}/account`);
    assert.equal(new URL(r.url).pathname, "/login");
  });

  it("a replayed session cookie is rejected after logout", async () => {
    const b = new Browser();
    await passwordLogin(b, PW_EMAIL, PW_PASSWORD);
    const cookie = b.cookie(BASE, "__Host-session");
    const { csrf } = await csrfOf(b, "/account");
    await b.go(`${BASE}/logout`, { method: "POST", form: { csrf } });
    const r = await fetch(`${BASE}/account`, { headers: { cookie: `__Host-session=${cookie}` }, redirect: "manual" });
    assert.equal(r.status, 302);
  });

  it("throttles password logins: 5 failures per email+IP in 15 minutes", async () => {
    const b = new Browser();
    for (let i = 0; i < 5; i++) {
      const r = await passwordLogin(b, "throttle@example.com", `wrong-password-${i}`);
      assert.equal(r.res.status, 401);
    }
    const r = await passwordLogin(b, "throttle@example.com", "anything-at-all");
    assert.equal(r.res.status, 429);
    assert.match(r.text, /失敗次數過多/);
  });

  it("non-invited GitHub user is asked for an invite and not let in", async () => {
    const b = new Browser();
    let r = await githubLogin(b, MALLORY);
    assert.equal(new URL(r.url).pathname, "/signup");
    assert.match(r.text, /mallory/);
    assert.equal(b.cookie(BASE, "__Host-session"), undefined);
    const csrf = inputValue(r.text, "csrf");
    r = await b.go(`${BASE}/signup`, { method: "POST", form: { csrf, kind: "oauth", invite: "not-a-real-invite" } });
    assert.equal(r.res.status, 400);
    assert.match(r.text, /邀請碼無效/);
    r = await b.go(`${BASE}/account`);
    assert.equal(new URL(r.url).pathname, "/login");
    // Logging in again still needs an invite: nothing was created.
    r = await githubLogin(new Browser(), MALLORY);
    assert.equal(new URL(r.url).pathname, "/signup");
  });

  it("GitHub user with an invite gets an account; next login goes straight in", async () => {
    const b = new Browser();
    let r = await githubLogin(b, MALLORY);
    const csrf = inputValue(r.text, "csrf");
    r = await b.go(`${BASE}/signup`, { method: "POST", form: { csrf, kind: "oauth", invite: INVITES.mallory } });
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /Mallory/);
    r = await githubLogin(new Browser(), MALLORY);
    assert.equal(new URL(r.url).pathname, "/account");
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

  it("Google login with invite; email equal to an existing account is NOT auto-linked", async () => {
    const b = new Browser();
    // Same email as the password user alice: must become a separate account (invite needed).
    let r = await googleLogin(b, { sub: "g-alice", email: PW_EMAIL, email_verified: true, name: "Alice G" });
    assert.equal(new URL(r.url).pathname, "/signup");
    const csrf = inputValue(r.text, "csrf");
    r = await b.go(`${BASE}/signup`, { method: "POST", form: { csrf, kind: "oauth", invite: INVITES.google } });
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /Alice G/);
    assert.doesNotMatch(r.text, /Email \+ 密碼/);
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

  it("link GitHub to the password account, then log in with it and reset the password", async () => {
    const b = new Browser();
    await passwordLogin(b, PW_EMAIL, PW_PASSWORD);
    let { csrf } = await csrfOf(b, "/account");
    fake.state.github = { id: 424242, login: "alice-gh", name: "Alice GH", email: PW_EMAIL };
    let r = await b.go(`${BASE}/auth/github/link`, { method: "POST", form: { csrf } });
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /已綁定新的登入方式/);
    assert.match(r.text, /alice-gh/);

    // Linking an identity that belongs to someone else is refused (no merge).
    ({ csrf } = await csrfOf(b, "/account"));
    fake.state.google = { sub: "g-alice", email: PW_EMAIL, email_verified: true, name: "Alice G" };
    r = await b.go(`${BASE}/auth/google/link`, { method: "POST", form: { csrf } });
    assert.match(r.text, /已經綁定到另一個帳號/);

    // Password change from a password session needs the current password.
    ({ csrf } = await csrfOf(b, "/account"));
    r = await b.go(`${BASE}/account/password`, { method: "POST", form: { csrf, current: "nope nope nope", password: "new password 1", password2: "new password 1" } });
    assert.equal(r.res.status, 401);

    // "Forgot password": sign in with the linked GitHub and set a new one without the old.
    const g = new Browser();
    r = await githubLogin(g, { id: 424242, login: "alice-gh", name: "Alice GH", email: PW_EMAIL });
    assert.equal(new URL(r.url).pathname, "/account");
    assert.match(r.text, /alice@example\.com/);
    ({ csrf } = await csrfOf(g, "/account"));
    const NEW = "brand new password 2";
    r = await g.go(`${BASE}/account/password`, { method: "POST", form: { csrf, password: NEW, password2: NEW } });
    assert.match(r.text, /密碼已更新/);
    r = await passwordLogin(new Browser(), PW_EMAIL, PW_PASSWORD);
    assert.equal(r.res.status, 401);
    r = await passwordLogin(new Browser(), PW_EMAIL, NEW);
    assert.equal(new URL(r.url).pathname, "/account");
    // keep the original password for the following tests
    const b2 = new Browser();
    await passwordLogin(b2, PW_EMAIL, NEW);
    ({ csrf } = await csrfOf(b2, "/account"));
    await b2.go(`${BASE}/account/password`, { method: "POST", form: { csrf, current: NEW, password: PW_PASSWORD, password2: PW_PASSWORD } });
  });

  it("admin sees all users", async () => {
    const r = await admin.go(`${BASE}/account`);
    assert.match(r.text, /<h2>使用者<\/h2>/);
    assert.match(r.text, /Mallory/);
    assert.match(r.text, /alice@example\.com/);
  });
});

describe("e2e auth: MCP OAuth flow", () => {
  let client;
  after(async () => {
    await client?.close().catch(() => {});
  });

  it("DCR → /authorize → password login → consent → code → token → tools/list", async () => {
    const reg = await registerClient("E2E MCP <client>");
    const { verifier, challenge } = pkce();
    const b = new Browser();

    // Not signed in: /authorize sends the browser to /login with next=/authorize?...
    let r = await b.go(authorizeUrl(reg.client_id, challenge, "st-1"));
    assert.equal(new URL(r.url).pathname, "/login");
    assert.match(r.text, /會再請你確認/);
    const next = inputValue(r.text, "next");
    assert.ok(next.startsWith("/authorize?"), next);

    r = await b.go(`${BASE}/login`, { method: "POST", form: { csrf: inputValue(r.text, "csrf"), next, email: PW_EMAIL, password: PW_PASSWORD } });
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
    await passwordLogin(b, PW_EMAIL, PW_PASSWORD);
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

describe("e2e auth: production hostname", () => {
  let prod;
  before(async () => {
    // Requests presented as https://memory.cojad.com with DEV_AUTH=1 in the env:
    // DEV_AUTH must be ignored because the hostname is not localhost.
    prod = await startWrangler({ port: PROD_PORT, persist, host: "memory.cojad.com", vars: { DEV_AUTH: 1, SESSION_SECRET: TEST_SESSION_SECRET } });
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

  it("GitHub login without a configured secret is reported, not attempted", async () => {
    const r = await fetch(`${prod.base}/auth/github/start`, { redirect: "manual" });
    assert.equal(r.status, 503);
  });
});
