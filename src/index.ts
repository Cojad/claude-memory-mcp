import { env as workerEnv } from "cloudflare:workers";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { authenticateMcpRequest, getUserId } from "./auth";
import type { Env } from "./env";
import { createMemoryServer } from "./mcp/server";

/**
 * Stateless MCP handler (MCP SDK v2 via agents/mcp/server). A fresh McpServer is built
 * per request for the user in the auth context (ctx.props — set by our stage-1 dev auth,
 * and in stage 2 by @cloudflare/workers-oauth-provider from completeAuthorization props).
 */
const mcpHandler = createMcpHandler(async () => {
  const userId = getUserId(getMcpAuthContext()?.props);
  if (!userId) throw new Error("MCP request without an authenticated user");
  return createMemoryServer({ db: (workerEnv as unknown as Env).DB, userId });
});

function unauthorized(): Response {
  return Response.json(
    { error: "unauthorized", error_description: "Authentication required." },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="claude-memory"' } },
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true });
    }

    if (url.pathname === "/mcp") {
      // Stage 2: this branch moves into OAuthProvider's apiHandler, which validates the
      // bearer token and sets ctx.props = { userId } before calling mcpHandler.
      const props = await authenticateMcpRequest(request, env);
      if (!props) return unauthorized();
      const authedCtx = {
        waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p),
        passThroughOnException: () => ctx.passThroughOnException(),
        props,
      } as unknown as ExecutionContext;
      return mcpHandler(request, env, authedCtx);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
