import type { Env } from "./env";
import { ensureUser } from "./store/users";

/** Fixed user used only in local DEV_AUTH mode. */
export const DEV_USER_ID = "dev-user";

/**
 * Props attached to an authenticated MCP request. @cloudflare/workers-oauth-provider
 * puts what /authorize passed to `completeAuthorization({ props })` on `ctx.props`.
 */
export interface AuthProps {
  userId: string;
}

/**
 * The single place that turns request props into a user id. Every storage call is
 * scoped by the value returned here.
 */
export function getUserId(props: unknown): string | null {
  if (typeof props !== "object" || props === null) return null;
  const userId = (props as Record<string, unknown>).userId;
  return typeof userId === "string" && userId.length > 0 ? userId : null;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * DEV_AUTH is a local-development convenience only: it applies when DEV_AUTH === "1"
 * AND the request hostname is a loopback name AND no Authorization header was sent
 * (a request with a bearer token always goes through OAuth validation).
 */
export function isDevAuthRequest(request: Request, env: Env): boolean {
  if (env.DEV_AUTH !== "1") return false;
  if (request.headers.has("Authorization")) return false;
  return LOOPBACK_HOSTNAMES.has(new URL(request.url).hostname);
}

/** Props for a DEV_AUTH request: a fixed, auto-created (non-admin) dev user. */
export async function devAuthProps(env: Env): Promise<AuthProps> {
  await ensureUser(env.DB, DEV_USER_ID, { displayName: "Dev user", role: "user" });
  return { userId: DEV_USER_ID };
}
