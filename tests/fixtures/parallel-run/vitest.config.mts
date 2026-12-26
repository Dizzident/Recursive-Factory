// A run of its own, started by tests/parallel-isolation.test.ts: the project's real configuration around two test
// files that must run at the same time.
import { defineConfig } from "vitest/config";

import base from "../../../vitest.config";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    // Not named *.test.ts, so the main run never picks them up.
    include: ["tests/fixtures/parallel-run/{one,two}.ts"],
    // The outer run keeps its results in the same place.
    cache: false,
    fileParallelism: true,
    maxWorkers: 2
  }
});
