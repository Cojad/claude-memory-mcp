import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  DB: D1Database;
  /** KV namespace required by @cloudflare/workers-oauth-provider (clients, grants, tokens). */
  OAUTH_KV: KVNamespace;
  /** Set by OAuthProvider before our default handler runs. */
  OAUTH_PROVIDER?: OAuthHelpers;
  /** Workers static assets (public/, built by scripts/build-edit.mjs): the online editor. */
  ASSETS?: Fetcher;

  /**
   * Canonical URL of the MCP endpoint (RFC 9728 `resource`, token audience), e.g.
   * "https://memory.example.com/mcp". Its origin is also the public origin of the web
   * pages and the OAuth issuer. Local dev / e2e override it with http://localhost:<port>/mcp.
   */
  MCP_RESOURCE: string;

  // --- vars (non-secret)
  /** GitHub OAuth App client id. GitHub login is offered only when this and GH_OAUTH_CLIENT_SECRET are set. */
  GITHUB_CLIENT_ID?: string;
  /** Google OAuth client id (optional). Google login is offered only when this and GOOGLE_OAUTH_CLIENT_SECRET are set. */
  GOOGLE_CLIENT_ID?: string;
  /** GitHub login that becomes admin on first sign-in while no admin exists. */
  ADMIN_GITHUB_LOGIN?: string;
  /** Per-account quotas (src/store/quota.ts); numbers or numeric strings, defaults when unset. */
  MAX_MEMORIES_PER_USER?: string | number;
  MAX_TOTAL_BYTES_PER_USER?: string | number;

  // --- secrets (wrangler secret put, from GitHub repo secrets at deploy time)
  GH_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  /** HMAC key for session / CSRF / state cookies and remembered consent. >= 32 chars. */
  SESSION_SECRET?: string;

  /**
   * "1" only in local development (.dev.vars). Serves /mcp without a token as a fixed
   * dev user — honoured only when the request hostname is localhost / 127.0.0.1.
   */
  DEV_AUTH?: string;

  /**
   * Test-only overrides of the upstream provider endpoints, used by the e2e fake
   * provider. Never set in production; ignored unless they point at a loopback host.
   */
  GITHUB_AUTHORIZE_URL?: string;
  GITHUB_TOKEN_URL?: string;
  GITHUB_API_URL?: string;
  GOOGLE_AUTHORIZE_URL?: string;
  GOOGLE_TOKEN_URL?: string;
}
