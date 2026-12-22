import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url))
    }
  },
  test: {
    environment: "node",
    globalSetup: ["./tests/global-setup.ts"],
    setupFiles: ["./tests/env-setup.ts", "./tests/setup.ts"],
    fileParallelism: false,
    // Tests that run real git took just over the default 5 s while sessions ran their own checks on the same host
    // (2026-12-22); a hang still fails, only later.
    testTimeout: 20_000
  }
});
