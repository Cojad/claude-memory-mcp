import { afterAll, inject } from "vitest";
import { getPlatformProxy } from "wrangler";
import { ensureUser } from "../../src/store/users";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>> | null = null;

/** Real local D1 (miniflare/workerd) with the migrations applied in global-setup. */
export async function getDb(): Promise<D1Database> {
  if (!proxy) {
    proxy = await getPlatformProxy<{ DB: D1Database }>({
      configPath: "wrangler.jsonc",
      // `wrangler --persist-to <dir>` stores state under <dir>/v3
      persist: { path: `${inject("d1PersistDir")}/v3` },
    });
  }
  return proxy.env.DB;
}

afterAll(async () => {
  await proxy?.dispose();
  proxy = null;
});

let n = 0;
/** A fresh user per test, so tests are isolated without resetting the database. */
export async function newUser(db: D1Database, prefix = "u"): Promise<string> {
  const id = `${prefix}-${Date.now().toString(36)}-${(n++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  await ensureUser(db, id);
  return id;
}

/** A controllable clock. */
export function clock(start = "2026-12-07T10:00:00.000Z") {
  let t = Date.parse(start);
  const now = () => new Date(t);
  now.advance = (ms: number) => {
    t += ms;
  };
  now.set = (iso: string) => {
    t = Date.parse(iso);
  };
  return now;
}
