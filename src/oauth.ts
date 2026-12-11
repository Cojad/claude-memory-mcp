/**
 * OAuth 2.1 authorization server for MCP clients (@cloudflare/workers-oauth-provider),
 * combined with the protected resource /mcp in one Worker.
 *
 *   /.well-known/oauth-protected-resource/mcp   RFC 9728 metadata (library)
 *   /.well-known/oauth-authorization-server     RFC 8414 metadata (library)
 *   /register                                   RFC 7591 Dynamic Client Registration (library)
 *   /token                                      code + refresh token grants, revocation (library)
 *   /authorize                                  ours (src/web/routes.ts): sign in, consent, completeAuthorization
 *   /mcp                                        bearer-protected; ctx.props = { userId }
 *
 * The canonical resource URL comes from env.MCP_RESOURCE, so the provider is built
 * lazily (once per distinct value; in practice once per isolate).
 */
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { getUserId } from "./auth";
import type { Env } from "./env";
import { createMemoryServer } from "./mcp/server";
import { quotaFromEnv } from "./store/quota";
import { MCP_SCOPE, handleWeb } from "./web/routes";

const LOCAL_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];

function mcpHostnames(resource: string): string[] {
  return [...new Set([new URL(resource).hostname, ...LOCAL_HOSTNAMES])];
}

type Handler = (request: Request, env: unknown, ctx: ExecutionContext) => Promise<Response>;

const mcpHandlers = new Map<string, Handler>();

/**
 * Stateless MCP handler (MCP SDK v2 via agents/mcp/server). A fresh McpServer is built
 * per request for the user in the auth context (ctx.props from the OAuth grant, or the
 * dev user in local DEV_AUTH mode).
 */
export function getMcpHandler(resource: string): Handler {
  let h = mcpHandlers.get(resource);
  if (!h) {
    const hosts = mcpHostnames(resource);
    h = createMcpHandler(
      async () => {
        const userId = getUserId(getMcpAuthContext()?.props);
        if (!userId) throw new Error("MCP request without an authenticated user");
        const env = workerEnv as unknown as Env;
        return createMemoryServer({ db: env.DB, userId, quota: quotaFromEnv(env) });
      },
      {
        route: new URL(resource).pathname,
        allowedHostnames: hosts,
        // Requests without Origin (server-side MCP clients such as claude.ai) are always accepted.
        allowedOriginHostnames: [...hosts, "claude.ai", "claude.com"],
      },
    );
    mcpHandlers.set(resource, h);
  }
  return h;
}

const providers = new Map<string, OAuthProvider<Env>>();

export function getOAuthProvider(env: Env): OAuthProvider<Env> {
  const resource = env.MCP_RESOURCE;
  if (!resource) throw new Error("MCP_RESOURCE is not configured");
  let p = providers.get(resource);
  if (!p) {
    const issuer = new URL(resource).origin;
    const mcp = getMcpHandler(resource);
    p = new OAuthProvider<Env>({
      apiRoute: new URL(resource).pathname,
      apiHandler: { fetch: (request, env, ctx) => mcp(request, env, ctx) },
      defaultHandler: { fetch: (request, env) => handleWeb(request, env as Env) },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      // claude.ai appends offline_access when it is listed, to get a refresh token.
      scopesSupported: [MCP_SCOPE, "offline_access"],
      requiredScopes: [MCP_SCOPE],
      resourceMetadata: {
        resource,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
        resource_name: "Claude 記憶 (claude-memory)",
      },
      accessTokenTTL: 3600,
      // A grant lives while the client keeps refreshing; idle for 30 days → sign in again.
      refreshTokenTTL: 30 * 24 * 3600,
      refreshTokenIdleTTL: 30 * 24 * 3600,
      // Claude Code identifies itself with a Client ID Metadata Document; needs the
      // global_fetch_strictly_public compatibility flag (wrangler.jsonc).
      clientIdMetadataDocumentEnabled: true,
      onError: ({ code, description, status, internal }) => {
        if (status >= 500) console.error(`oauth error ${status} ${code}: ${description}`, internal);
      },
    });
    providers.set(resource, p);
  }
  return p;
}

