import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/core/src/**/*.test.ts",
      "packages/agent/src/**/*.test.ts",
      "packages/cli/src/**/*.test.ts",
      "packages/extension/src/**/*.test.ts",
      "workers/relay/src/**/*.test.ts",
      "workers/auth/src/**/*.test.ts",
      "workers/directory/src/**/*.test.ts",
      "workers/lighthouse/src/**/*.test.ts",
      "workers/mcp/src/**/*.test.ts",
      "workers/settle/src/**/*.test.ts",
      "agent/**/*.test.ts",
      "scripts/**/*.test.ts",
    ],
  },
});
