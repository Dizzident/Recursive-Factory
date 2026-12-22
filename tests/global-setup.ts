// Runs once in the main vitest process: creates one per-run temp root, points the RF_* paths into it and TMPDIR at its
// `tmp` folder (workers and their child processes inherit process.env), and removes the root afterwards. A test that
// left anything in `tmp` fails the run. tests/env-setup.ts is the per-worker safety net.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HERMETIC_DEFAULTS, applyHermeticEnv } from "./env-setup-lib";

/** Entries tools create themselves, not tests: Node writes its compile cache under TMPDIR. */
const TOOL_ENTRIES = new Set(["node-compile-cache"]);

/**
 * Throws when `dir` holds anything. Only the top level is read, and only the count and those names are reported:
 * what is inside a leftover may be sensitive.
 */
export function assertNoLeftovers(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => !TOOL_ENTRIES.has(name)).sort();
  } catch {
    throw new Error("The test temp folder could not be listed, so leftovers were not checked.");
  }
  if (names.length) {
    throw new Error(`Tests left ${names.length} entries in the temp folder: ${names.join(", ")}`);
  }
}

export default function setup(): () => void {
  // Tests must never make real (paid) Claude calls, whatever login the shell running them has.
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;

  const names = ["TMPDIR", ...Object.keys(HERMETIC_DEFAULTS)];
  const previous = names.map((name) => [name, process.env[name]] as const);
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
  const tmp = join(root, "tmp");
  try {
    // As root, project users the tests create must pass through to their folders (tests/temp.ts PASSABLE_MODE).
    const mode = process.getuid?.() === 0 ? 0o711 : 0o700;
    chmodSync(root, mode);
    // The RF_* directory goes beside `tmp`, so it does not count as a leftover.
    process.env.TMPDIR = root;
    applyHermeticEnv(process.env);
    mkdirSync(tmp, { mode });
    chmodSync(tmp, mode);
    process.env.TMPDIR = tmp;
  } catch (error) {
    restore();
    remove();
    throw error;
  }

  return () => {
    restore();
    try {
      assertNoLeftovers(tmp);
    } finally {
      remove();
    }
    if (existsSync(root)) {
      throw new Error(`Test temp directory was not removed: ${root}`);
    }
  };
}
