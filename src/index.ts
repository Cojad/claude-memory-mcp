import { devAuthProps, isDevAuthRequest } from "./auth";
import type { Env } from "./env";
import { getMcpHandler, getOAuthProvider } from "./oauth";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Local development only (see isDevAuthRequest): /mcp as a fixed dev user.
    if (env.MCP_RESOURCE && url.pathname === new URL(env.MCP_RESOURCE).pathname && isDevAuthRequest(request, env)) {
      const props = await devAuthProps(env);
      const devCtx = {
        waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p),
        passThroughOnException: () => ctx.passThroughOnException(),
        props,
      } as unknown as ExecutionContext;
      return getMcpHandler(env.MCP_RESOURCE)(request, env, devCtx);
    }

    if (url.pathname === "/health" && request.method === "GET") return Response.json({ ok: true });

    // Everything else: OAuth metadata / registration / token endpoints, bearer-protected
    // /mcp, and our web pages (defaultHandler).
    return getOAuthProvider(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
