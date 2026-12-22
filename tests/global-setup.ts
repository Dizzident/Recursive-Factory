// Runs once in the main vitest process: creates one per-run temp root, points TMPDIR and the RF_* paths into it
// (workers and their child processes inherit process.env) and removes the root afterwards, so tests that do not
// clean up their own mkdtemp directories leave nothing behind. tests/env-setup.ts is the per-worker safety net.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HERMETIC_DEFAULTS, applyHermeticEnv } from "./env-setup-lib";

export default function setup(): () => void {
  // Tests must never make real (paid) Claude calls, whatever login the shell running them has.
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;

  const names = ["TMPDIR", ...Object.keys(HERMETIC_DEFAULTS)];
  const previous = names.map((name) => [name, process.env[name]] as const);
  // A short prefix: tests create Unix sockets below this directory, and socket paths have a small length limit.
  const root = mkdtempSync(join(tmpdir(), "rf-run-"));
  process.env.TMPDIR = root;
  applyHermeticEnv(process.env);

  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (existsSync(root)) {
      throw new Error(`Test temp directory was not removed: ${root}`);
    }
  };
}
