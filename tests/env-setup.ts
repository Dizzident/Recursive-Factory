// Runs in every worker before tests/setup.ts and therefore before any app module is imported: gives the worker its own
// TMPDIR and RF_* paths below the temp root tests/global-setup.ts made for this run.
import { rmSync } from "node:fs";

import { RUN_DIR_VARIABLE, applyHermeticEnv, applyWorkerEnv } from "./env-setup-lib";

const runDir = process.env[RUN_DIR_VARIABLE];
if (runDir) {
  applyWorkerEnv(process.env, runDir);
} else {
  // Safety net for a run without the global setup.
  const root = applyHermeticEnv(process.env);
  if (root) {
    process.on("exit", () => rmSync(root, { recursive: true, force: true }));
  }
}

// Workers too: no real Claude login in tests (see tests/global-setup.ts).
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
delete process.env.ANTHROPIC_API_KEY;
