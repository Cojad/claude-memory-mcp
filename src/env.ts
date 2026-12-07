export interface Env {
  DB: D1Database;
  /** "1" only in local development (.dev.vars). Serves /mcp as a fixed dev user. */
  DEV_AUTH?: string;
  // Stage 2: OAUTH_KV: KVNamespace; OAUTH_PROVIDER: OAuthHelpers; MCP_RESOURCE: string; SESSION_SECRET: string
}
