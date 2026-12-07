// Applies the real D1 migrations (wrangler d1 migrations apply --local) to a fresh
// persistence directory shared by the worker-integration tests.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup({ provide }: { provide: (key: string, value: unknown) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "cmm-d1-"));
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", dir], {
    stdio: "pipe",
    env: { ...process.env, CI: "1" },
  });
  provide("d1PersistDir", dir);
  return () => rmSync(dir, { recursive: true, force: true });
}

declare module "vitest" {
  export interface ProvidedContext {
    d1PersistDir: string;
  }
}
