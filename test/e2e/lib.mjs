// Shared helpers for the e2e suites: `wrangler dev` lifecycle, local D1, a tiny browser.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ROOT = new URL("../..", import.meta.url).pathname;
export const WRANGLER = join(ROOT, "node_modules/.bin/wrangler");

export const TEST_SESSION_SECRET = "e2e-session-secret-0123456789abcdef0123456789abcdef";

export function workDir() {
  return mkdtempSync(join(tmpdir(), "cmm-e2e-"));
}

/** Apply the real migrations to a fresh local D1 under `persist`. */
export function migrate(persist) {
  execFileSync(WRANGLER, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persist], {
    cwd: ROOT,
    stdio: "pipe",
    env: { ...process.env, CI: "1" },
  });
}

/** Run SQL against the local D1 (only while no wrangler dev uses the same directory). */
export function sql(persist, command) {
  return execFileSync(WRANGLER, ["d1", "execute", "DB", "--local", "--persist-to", persist, "--json", "--command", command], {
    cwd: ROOT,
    stdio: "pipe",
    env: { ...process.env, CI: "1" },
  }).toString();
}

export const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");
export const b64url = (buf) => Buffer.from(buf).toString("base64url");
export const randomToken = (n = 16) => b64url(randomBytes(n));

// Fake GitHub / Google (test/e2e/fake-provider.mjs): client ids as in wrangler.jsonc, test secrets.
export const GITHUB_CLIENT_ID = "e2e-github-client-id";
export const GOOGLE_CLIENT_ID = "e2e-google-client-id.apps.googleusercontent.com";
export const GH_SECRET = "e2e-gh-secret";
export const GOOGLE_SECRET = "e2e-google-secret";

/** Options for startFakeProvider, for a Worker served at `base`. */
export function fakeProviderConfig(port, base) {
  return {
    port,
    github: { clientId: GITHUB_CLIENT_ID, clientSecret: GH_SECRET, redirectUri: `${base}/auth/github/callback` },
    google: { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, redirectUri: `${base}/auth/google/callback` },
  };
}

/** Worker vars that point GitHub / Google login at the fake provider. */
export function providerVars(fakeBase, { google = true } = {}) {
  return {
    GITHUB_CLIENT_ID,
    GH_OAUTH_CLIENT_SECRET: GH_SECRET,
    GITHUB_AUTHORIZE_URL: `${fakeBase}/gh/authorize`,
    GITHUB_TOKEN_URL: `${fakeBase}/gh/token`,
    GITHUB_API_URL: `${fakeBase}/gh/api`,
    ...(google
      ? { GOOGLE_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET: GOOGLE_SECRET, GOOGLE_AUTHORIZE_URL: `${fakeBase}/google/auth`, GOOGLE_TOKEN_URL: `${fakeBase}/google/token` }
      : { GOOGLE_CLIENT_ID: "" }),
  };
}

/** Sign in (or sign up) through the fake provider as `user`. */
export async function oauthLogin(browser, base, fake, provider, user, next = "/account") {
  fake.state[provider] = user;
  return browser.go(`${base}/auth/${provider}/start?next=${encodeURIComponent(next)}`);
}

/**
 * Start `wrangler dev`. By default the Worker sees requests as http://127.0.0.1:<port>
 * (--local-upstream, needed because wrangler.jsonc has a custom-domain route). With
 * `host`, requests are presented as https://<host> (simulates production hostname).
 */
export async function startWrangler({ port, persist, vars, host }) {
  const envPath = join(persist, `.env.${port}`);
  writeFileSync(envPath, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  const upstream = host ? ["--host", host, "--upstream-protocol", "https"] : ["--local-upstream", `127.0.0.1:${port}`];
  const proc = spawn(
    WRANGLER,
    ["dev", "--port", String(port), "--ip", "127.0.0.1", ...upstream, "--persist-to", persist, "--env-file", envPath,
      "--show-interactive-dev-session=false", "--log-level", "warn"],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } },
  );
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (proc.exitCode !== null) throw new Error(`wrangler dev exited:\n${log}`);
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return { proc, base, log: () => log };
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  proc.kill("SIGTERM");
  throw new Error(`wrangler dev did not start:\n${log}`);
}

export async function stop(w) {
  if (!w || w.proc.exitCode !== null) return;
  const done = new Promise((r) => w.proc.once("exit", r));
  w.proc.kill("SIGTERM");
  await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]);
  if (w.proc.exitCode === null) w.proc.kill("SIGKILL");
}

/** Decode the HTML entities our templates produce (&#NN;). */
export function unescapeHtml(s) {
  return s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
}

/** Value of a hidden/text input by name (first match). */
export function inputValue(html, name) {
  const m = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
  return m ? unescapeHtml(m[1]) : null;
}

/**
 * Minimal browser: cookie jar per host, manual redirects. `stopAt` prefixes end a
 * redirect chain (e.g. an MCP client's redirect_uri) and return that URL.
 */
export class Browser {
  constructor() {
    this.jars = new Map();
  }
  jar(url) {
    const host = new URL(url).host;
    if (!this.jars.has(host)) this.jars.set(host, new Map());
    return this.jars.get(host);
  }
  cookie(url, name) {
    return this.jar(url).get(name);
  }
  async request(url, { method = "GET", form, headers = {} } = {}) {
    const jar = this.jar(url);
    const h = { ...headers };
    if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    let body;
    if (form) {
      body = new URLSearchParams(form).toString();
      h["content-type"] = "application/x-www-form-urlencoded";
    }
    const res = await fetch(url, { method, headers: h, body, redirect: "manual" });
    for (const sc of res.headers.getSetCookie()) {
      const [pair, ...attrs] = sc.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  }
  /** Request and follow redirects. Returns { res, url, text, stopped }. */
  async go(url, opts = {}, stopAt = []) {
    let res = await this.request(url, opts);
    let current = url;
    for (let i = 0; i < 15 && res.status >= 300 && res.status < 400; i++) {
      const loc = new URL(res.headers.get("location"), current).toString();
      if (stopAt.some((p) => loc.startsWith(p))) return { res, url: loc, text: "", stopped: true };
      current = loc;
      res = await this.request(current);
    }
    return { res, url: current, text: await res.text(), stopped: false };
  }
}
