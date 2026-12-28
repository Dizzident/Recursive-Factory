import { availableParallelism } from "node:os";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

import { canRunFilesInParallel } from "./tests/env-setup-lib";
import { balancedShard, testFileWeights } from "./tests/shard-balance";

/** `--shard=i/n` (GitHub CI's parts) split by measured time instead of by file count (tests/shard-balance.ts). */
class BalancedSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    return balancedShard(files, (spec) => relative(root, spec.moduleId).split(sep).join("/"), testFileWeights(root), shard.index, shard.count);
  }
}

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
    // (2026-12-22), and over 20 s as root in GitHub CI, where files run one at a time (run 52208373782, 2026-12-28).
    // A hang still fails, only later. A test with a limit of its own keeps it.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    sequence: { sequencer: BalancedSequencer }
  }
});
