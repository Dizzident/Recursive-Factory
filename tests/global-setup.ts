// Runs once in the main vitest process: creates one temp root for the run and tells the workers where it is
// (RF_TEST_RUN_DIR); tests/env-setup.ts gives each worker its own TMPDIR and RF_* paths below it. Removes the root
// afterwards. A test that left anything in a TMPDIR of the run fails the run.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RUN_DIR_VARIABLE, WORKER_TMP, sharedDirMode, suppliedPaths } from "./env-setup-lib";

/** Entries tools create themselves, not tests: Node writes its compile cache under TMPDIR. */
const TOOL_ENTRIES = new Set(["node-compile-cache"]);

/**
 * Throws when one of `dirs` holds anything. Only the top level is read, and only the count and those names are
 * reported: what is inside a leftover may be sensitive.
 */
export function assertNoLeftovers(...dirs: string[]): void {
  let names: string[];
  try {
    names = dirs.flatMap((dir) => readdirSync(dir)).filter((name) => !TOOL_ENTRIES.has(name)).sort();
  } catch {
    throw new Error("The test temp folder could not be listed, so leftovers were not checked.");
  }
  if (names.length) {
    throw new Error(`Tests left ${names.length} entries in the temp folder: ${names.join(", ")}`);
  }
}

export default function setup(project?: { config: { maxWorkers: number } }): () => void {
  // vitest.config.ts already turns parallel files off then; this stops a run that turned them on again.
  const shared = suppliedPaths(process.env);
  if (shared.length && (project?.config.maxWorkers ?? 1) > 1) {
    throw new Error(
      `${shared.join(", ")} is set in the environment, so all test files would share it and must run one at a time: ` +
        "unset it, or run with VITEST_MAX_WORKERS=1."
    );
  }

  // Tests must never make real (paid) Claude calls, whatever login the shell running them has.
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;

  const previous = ["TMPDIR", RUN_DIR_VARIABLE].map((name) => [name, process.env[name]] as const);
  const restore = () => {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  };
  // Short names: tests create Unix sockets below this directory, and socket paths have a small length limit.
  const root = mkdtempSync(join(tmpdir(), "rf-run-"));
  const remove = () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // For this process and for a run whose configuration does not use tests/env-setup.ts.
  const tmp = join(root, "tmp");
  try {
    chmodSync(root, sharedDirMode());
    mkdirSync(tmp);
    chmodSync(tmp, sharedDirMode());
    process.env.TMPDIR = tmp;
    process.env[RUN_DIR_VARIABLE] = root;
  } catch (error) {
    restore();
    remove();
    throw error;
  }

  return () => {
    restore();
    try {
      assertNoLeftovers(tmp, ...readdirSync(root).filter((name) => WORKER_TMP.test(name)).map((name) => join(root, name)));
    } finally {
      remove();
    }
    if (existsSync(root)) {
      throw new Error(`Test temp directory was not removed: ${root}`);
    }
  };
}
