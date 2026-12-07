import { defineConfig } from "vitest/config";

// Integration tests for the storage layer and MCP tools against real local D1
// (wrangler getPlatformProxy → miniflare/workerd). @cloudflare/vitest-pool-workers
// is not used because it requires vitest 4 (this repo uses vitest 5).
export default defineConfig({
  test: {
    include: ["test/worker/**/*.test.ts"],
    globalSetup: ["test/worker/global-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    maxWorkers: 1,
  },
});
