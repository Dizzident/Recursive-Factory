// Per-worker safety net, runs before tests/setup.ts and therefore before any app module is imported.
// Normally tests/global-setup.ts has already set every RF_* path and this does nothing.
import { rmSync } from "node:fs";

import { applyHermeticEnv } from "./env-setup-lib";

const root = applyHermeticEnv(process.env);
if (root) {
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));
}

// Workers too: no real Claude login in tests (see tests/global-setup.ts).
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
delete process.env.ANTHROPIC_API_KEY;
