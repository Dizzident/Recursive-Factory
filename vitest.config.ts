import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

import { canRunFilesInParallel } from "./tests/env-setup-lib";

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
    // Test files run side by side, each in a process with its own database, RF_* paths and TMPDIR
    // (tests/env-setup-lib.ts). Processes, not threads: tests start agent hosts, which change the umask.
    // To run the files one at a time: `VITEST_MAX_WORKERS=1 npm test` (also with `npm run test:leftovers`).
    pool: "forks",
    fileParallelism: canRunFilesInParallel(process.env, process.getuid?.()),
    // Not one per CPU: several sessions run their own checks on the same host.
    maxWorkers: Math.min(4, availableParallelism()),
    // Tests that run real git took just over the default 5 s while sessions ran their own checks on the same host
    // (2026-12-22); a hang still fails, only later.
    testTimeout: 20_000
  }
});
