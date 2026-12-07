import type { Env } from "./env";
import { ensureUser } from "./store/users";

/** Fixed user used only when DEV_AUTH=1 (local `wrangler dev`). */
export const DEV_USER_ID = "dev-user";

/**
 * Props attached to an authenticated MCP request.
 * Stage 2: @cloudflare/workers-oauth-provider puts whatever the login flow passed to
 * `completeAuthorization({ props })` on `ctx.props`; we will pass `{ userId }` there.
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

export function isDevAuth(env: Env): boolean {
  return env.DEV_AUTH === "1";
}

/**
 * Stage 1 authentication for /mcp: only DEV_AUTH=1 is accepted, mapped to a fixed,
 * auto-created dev user. Returns the props to attach to the request, or null (→ 401).
 * Stage 2 replaces this with OAuthProvider, which validates the bearer token and sets ctx.props.
 */
export async function authenticateMcpRequest(_request: Request, env: Env): Promise<AuthProps | null> {
  if (!isDevAuth(env)) return null;
  await ensureUser(env.DB, DEV_USER_ID, { displayName: "Dev user", role: "admin" });
  return { userId: DEV_USER_ID };
}
