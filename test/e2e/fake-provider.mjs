// Fake GitHub OAuth + Google OIDC provider for the e2e tests. Checks what a real
// provider would check (client id/secret, redirect_uri, PKCE S256) and lets the test
// choose who "signs in" next.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const b64url = (b) => Buffer.from(b).toString("base64url");
const s256 = (v) => b64url(createHash("sha256").update(v).digest());

export async function startFakeProvider({ port, github, google }) {
  const codes = new Map();
  const tokens = new Map();
  const state = {
    /** next GitHub user: { id, login, name, email } */
    github: null,
    /** next Google user: { sub, email, email_verified, name, badNonce?, badAud? } */
    google: null,
    requests: [],
  };

  const readBody = (req) =>
    new Promise((resolve) => {
      let d = "";
      req.on("data", (c) => (d += c));
      req.on("end", () => resolve(d));
    });
  const json = (res, status, obj) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  const fail = (res, msg) => json(res, 400, { error: "invalid_request", error_description: msg });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    state.requests.push(`${req.method} ${url.pathname}`);
    try {
      // ---- GitHub
      if (url.pathname === "/gh/authorize") {
        const q = url.searchParams;
        if (q.get("client_id") !== github.clientId) return fail(res, "client_id");
        if (q.get("redirect_uri") !== github.redirectUri) return fail(res, "redirect_uri");
        if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) return fail(res, "pkce");
        if (!/read:user/.test(q.get("scope") ?? "")) return fail(res, "scope");
        if (!state.github) return fail(res, "no user configured");
        const code = b64url(randomBytes(12));
        codes.set(code, { p: "github", user: state.github, challenge: q.get("code_challenge"), redirectUri: q.get("redirect_uri") });
        const to = new URL(q.get("redirect_uri"));
        to.searchParams.set("code", code);
        to.searchParams.set("state", q.get("state"));
        res.writeHead(302, { location: to.toString() });
        return res.end();
      }
      if (url.pathname === "/gh/token" && req.method === "POST") {
        const f = new URLSearchParams(await readBody(req));
        const c = codes.get(f.get("code"));
        codes.delete(f.get("code"));
        if (!c || c.p !== "github") return json(res, 200, { error: "bad_verification_code" });
        if (f.get("client_id") !== github.clientId || f.get("client_secret") !== github.clientSecret) return json(res, 200, { error: "incorrect_client_credentials" });
        if (f.get("redirect_uri") !== c.redirectUri) return json(res, 200, { error: "redirect_uri_mismatch" });
        if (s256(f.get("code_verifier") ?? "") !== c.challenge) return json(res, 200, { error: "invalid_grant" });
        const tok = `gho_${b64url(randomBytes(12))}`;
        tokens.set(tok, c.user);
        return json(res, 200, { access_token: tok, token_type: "bearer", scope: "read:user,user:email" });
      }
      if (url.pathname.startsWith("/gh/api/")) {
        if (!req.headers["user-agent"]) return json(res, 403, { message: "User-Agent required" });
        const user = tokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
        if (!user) return json(res, 401, { message: "Bad credentials" });
        if (url.pathname === "/gh/api/user") return json(res, 200, { id: user.id, login: user.login, name: user.name ?? null, email: null });
        if (url.pathname === "/gh/api/user/emails") return json(res, 200, [{ email: user.email, primary: true, verified: true }]);
      }

      // ---- Google
      if (url.pathname === "/google/auth") {
        const q = url.searchParams;
        if (q.get("client_id") !== google.clientId) return fail(res, "client_id");
        if (q.get("redirect_uri") !== google.redirectUri) return fail(res, "redirect_uri");
        if (q.get("response_type") !== "code") return fail(res, "response_type");
        if (q.get("scope") !== "openid email profile") return fail(res, "scope");
        if (!q.get("nonce")) return fail(res, "nonce");
        if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) return fail(res, "pkce");
        if (!state.google) return fail(res, "no user configured");
        const code = b64url(randomBytes(12));
        codes.set(code, { p: "google", user: state.google, nonce: q.get("nonce"), challenge: q.get("code_challenge"), redirectUri: q.get("redirect_uri") });
        const to = new URL(q.get("redirect_uri"));
        to.searchParams.set("code", code);
        to.searchParams.set("state", q.get("state"));
        res.writeHead(302, { location: to.toString() });
        return res.end();
      }
      if (url.pathname === "/google/token" && req.method === "POST") {
        const f = new URLSearchParams(await readBody(req));
        const c = codes.get(f.get("code"));
        codes.delete(f.get("code"));
        if (!c || c.p !== "google") return json(res, 400, { error: "invalid_grant" });
        if (f.get("client_id") !== google.clientId || f.get("client_secret") !== google.clientSecret) return json(res, 401, { error: "invalid_client" });
        if (f.get("grant_type") !== "authorization_code" || f.get("redirect_uri") !== c.redirectUri) return json(res, 400, { error: "invalid_grant" });
        if (s256(f.get("code_verifier") ?? "") !== c.challenge) return json(res, 400, { error: "invalid_grant" });
        const now = Math.floor(Date.now() / 1000);
        const u = c.user;
        const claims = {
          iss: "https://accounts.google.com",
          aud: u.badAud ? "someone-else.apps.googleusercontent.com" : google.clientId,
          azp: google.clientId,
          sub: u.sub,
          email: u.email,
          email_verified: u.email_verified,
          name: u.name,
          iat: now,
          exp: now + 3600,
          nonce: u.badNonce ? "not-the-nonce" : c.nonce,
        };
        const idToken = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}.${b64url("fake-signature")}`;
        return json(res, 200, { access_token: "ya29.fake", id_token: idToken, token_type: "Bearer", expires_in: 3599 });
      }
      res.writeHead(404);
      res.end();
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return { state, close: () => new Promise((r) => server.close(r)), base: `http://127.0.0.1:${port}` };
}
