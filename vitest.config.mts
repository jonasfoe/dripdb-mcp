import { defineConfig } from "vitest/config";

const runIntegration = process.env.DRIPDB_MCP_RUN_INTEGRATION === "1";

export default defineConfig({
  test: {
    environment: "node",
    include: runIntegration
      ? ["test/liveDb.integration.test.ts"]
      : ["test/**/*.test.ts"],
    exclude: runIntegration
      ? ["node_modules/**"]
      : ["test/liveDb.integration.test.ts", "node_modules/**"],
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/extension.ts", "src/webview/**", "src/types.ts"],
    },
  },
});
