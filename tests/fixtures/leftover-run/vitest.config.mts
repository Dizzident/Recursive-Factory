// A run of its own, started by tests/temp-guard.test.ts: the real global setup around one test that leaks on purpose.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    environment: "node",
    globalSetup: [fileURLToPath(new URL("../../global-setup.ts", import.meta.url))],
    // Not named *.test.ts, so the main run never picks it up.
    include: ["leak.ts"],
    // The caller's RF_* paths are kept, which the global setup accepts only for files that run one at a time.
    fileParallelism: false
  }
});
