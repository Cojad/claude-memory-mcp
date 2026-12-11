/**
 * GitHub OAuth and Google OpenID Connect as login methods for our own accounts.
 * Both use the authorization code flow with PKCE (S256); `state` (and Google's
 * `nonce`) are bound to the browser by a short-lived signed cookie (see routes.ts).
 */
import type { Env } from "../env";
import type { ExternalProfile } from "../store/accounts";
import { b64url, b64urlDecodeText } from "./crypto";

export type UpstreamProvider = "github" | "google";

const DEFAULTS = {
  GITHUB_AUTHORIZE_URL: "https://github.com/login/oauth/authorize",
  GITHUB_TOKEN_URL: "https://github.com/login/oauth/access_token",
  GITHUB_API_URL: "https://api.github.com",
  GOOGLE_AUTHORIZE_URL: "https://accounts.google.com/o/oauth2/v2/auth",
  GOOGLE_TOKEN_URL: "https://oauth2.googleapis.com/token",
} as const;

export const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/**
 * Provider endpoint, overridable for tests. An override is honoured only when it
 * points at a loopback host, so a stray production setting cannot redirect logins.
 */
export function endpoint(env: Env, name: keyof typeof DEFAULTS): string {
  const v = env[name];
  if (typeof v === "string" && v.length > 0) {
    try {
      if (isLoopback(new URL(v).hostname)) return v.replace(/\/+$/, "");
    } catch {}
  }
  return DEFAULTS[name];
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

export class UpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamError";
  }
}

/** A provider is offered only when both its client id (var) and client secret are set. */
export function isConfigured(env: Env, p: UpstreamProvider): boolean {
  const [id, secret] = p === "github" ? [env.GITHUB_CLIENT_ID, env.GH_OAUTH_CLIENT_SECRET] : [env.GOOGLE_CLIENT_ID, env.GOOGLE_OAUTH_CLIENT_SECRET];
  return typeof id === "string" && id.trim() !== "" && typeof secret === "string" && secret !== "";
}

export async function authorizeUrl(
  env: Env,
  p: UpstreamProvider,
  o: { redirectUri: string; state: string; verifier: string; nonce: string },
): Promise<string> {
  const challenge = await pkceChallenge(o.verifier);
  if (p === "github") {
    const u = new URL(endpoint(env, "GITHUB_AUTHORIZE_URL"));
    u.searchParams.set("client_id", env.GITHUB_CLIENT_ID ?? "");
    u.searchParams.set("redirect_uri", o.redirectUri);
    u.searchParams.set("scope", "read:user user:email");
    u.searchParams.set("state", o.state);
    u.searchParams.set("allow_signup", "false");
    u.searchParams.set("code_challenge", challenge);
    u.searchParams.set("code_challenge_method", "S256");
    return u.toString();
  }
  const u = new URL(endpoint(env, "GOOGLE_AUTHORIZE_URL"));
  u.searchParams.set("client_id", env.GOOGLE_CLIENT_ID ?? "");
  u.searchParams.set("redirect_uri", o.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", "openid email profile");
  u.searchParams.set("state", o.state);
  u.searchParams.set("nonce", o.nonce);
  u.searchParams.set("prompt", "select_account");
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

const UA = "claude-memory-mcp";

async function postForm(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": UA },
    body: new URLSearchParams(body).toString(),
  });
  let json: unknown;
  try {
    json = await r.json();
  } catch {
    throw new UpstreamError(`token endpoint returned ${r.status} (not JSON)`);
  }
  if (!r.ok || typeof json !== "object" || json === null) throw new UpstreamError(`token endpoint returned ${r.status}`);
  const o = json as Record<string, unknown>;
  if (typeof o.error === "string") throw new UpstreamError(`token endpoint error: ${o.error}`);
  return o;
}

async function getJson(url: string, token: string): Promise<unknown> {
  const r = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": UA, "x-github-api-version": "2022-11-28" },
  });
  if (!r.ok) throw new UpstreamError(`${new URL(url).pathname} returned ${r.status}`);
  return r.json();
}

/** Exchange the code and return who signed in. */
export async function fetchProfile(
  env: Env,
  p: UpstreamProvider,
  o: { code: string; redirectUri: string; verifier: string; nonce: string },
  now = Date.now(),
): Promise<ExternalProfile> {
  if (p === "github") return githubProfile(env, o);
  return googleProfile(env, o, now);
}

async function githubProfile(env: Env, o: { code: string; redirectUri: string; verifier: string }): Promise<ExternalProfile> {
  const tok = await postForm(endpoint(env, "GITHUB_TOKEN_URL"), {
    client_id: env.GITHUB_CLIENT_ID ?? "",
    client_secret: env.GH_OAUTH_CLIENT_SECRET ?? "",
    code: o.code,
    redirect_uri: o.redirectUri,
    code_verifier: o.verifier,
  });
  const accessToken = tok.access_token;
  if (typeof accessToken !== "string" || !accessToken) throw new UpstreamError("GitHub returned no access token");
  const api = endpoint(env, "GITHUB_API_URL");
  const user = (await getJson(`${api}/user`, accessToken)) as { id?: unknown; login?: unknown; name?: unknown; email?: unknown };
  if (typeof user.id !== "number" && typeof user.id !== "string") throw new UpstreamError("GitHub user has no id");
  if (typeof user.login !== "string") throw new UpstreamError("GitHub user has no login");
  let email = typeof user.email === "string" ? user.email : null;
  try {
    const emails = (await getJson(`${api}/user/emails`, accessToken)) as { email: string; primary: boolean; verified: boolean }[];
    const primary = Array.isArray(emails) ? emails.find((e) => e.primary && e.verified) : undefined;
    if (primary) email = primary.email;
  } catch {
    // email is informational only; never used to match accounts
  }
  return {
    provider: "github",
    subject: String(user.id),
    display: user.login,
    name: typeof user.name === "string" && user.name ? user.name : user.login,
    email,
  };
}

export interface IdTokenClaims {
  iss?: unknown;
  aud?: unknown;
  azp?: unknown;
  exp?: unknown;
  iat?: unknown;
  sub?: unknown;
  nonce?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
}

/** Decode a JWT payload without verifying the signature (see googleProfile). */
export function decodeJwtPayload(jwt: string): IdTokenClaims {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new UpstreamError("id_token is not a JWT");
  try {
    return JSON.parse(b64urlDecodeText(parts[1]!)) as IdTokenClaims;
  } catch {
    throw new UpstreamError("id_token payload is not JSON");
  }
}

/** Validate the ID token claims (OIDC Core 3.1.3.7). Returns the profile. */
export function validateGoogleClaims(c: IdTokenClaims, o: { clientId: string; nonce: string }, now = Date.now()): ExternalProfile {
  if (typeof c.iss !== "string" || !GOOGLE_ISSUERS.includes(c.iss)) throw new UpstreamError("id_token: wrong issuer");
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(o.clientId)) throw new UpstreamError("id_token: wrong audience");
  if (aud.length > 1 && c.azp !== o.clientId) throw new UpstreamError("id_token: wrong azp");
  if (typeof c.exp !== "number" || c.exp * 1000 < now - 60_000) throw new UpstreamError("id_token: expired");
  if (typeof c.iat === "number" && c.iat * 1000 > now + 5 * 60_000) throw new UpstreamError("id_token: issued in the future");
  if (c.nonce !== o.nonce) throw new UpstreamError("id_token: nonce mismatch");
  if (typeof c.sub !== "string" || !c.sub) throw new UpstreamError("id_token: no subject");
  if (typeof c.email !== "string" || (c.email_verified !== true && c.email_verified !== "true")) {
    throw new UpstreamError("Google 帳號的 email 尚未驗證");
  }
  return { provider: "google", subject: c.sub, email: c.email, display: c.email, name: typeof c.name === "string" && c.name ? c.name : c.email };
}

async function googleProfile(env: Env, o: { code: string; redirectUri: string; verifier: string; nonce: string }, now: number): Promise<ExternalProfile> {
  const tok = await postForm(endpoint(env, "GOOGLE_TOKEN_URL"), {
    client_id: env.GOOGLE_CLIENT_ID ?? "",
    client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? "",
    code: o.code,
    redirect_uri: o.redirectUri,
    grant_type: "authorization_code",
    code_verifier: o.verifier,
  });
  if (typeof tok.id_token !== "string") throw new UpstreamError("Google returned no id_token");
  // The ID token comes straight from Google's token endpoint over TLS, so TLS server
  // validation stands in for the signature check (OIDC Core 3.1.3.7 step 6); the
  // claims are still validated.
  return validateGoogleClaims(decodeJwtPayload(tok.id_token), { clientId: env.GOOGLE_CLIENT_ID ?? "", nonce: o.nonce }, now);
}
