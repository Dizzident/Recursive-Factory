// Per-worker safety net, runs before tests/setup.ts and therefore before any app module is imported.
// Normally tests/global-setup.ts has already set every RF_* path and this does nothing.
import { rmSync } from "node:fs";

import { applyHermeticEnv } from "./env-setup-lib";

const root = applyHermeticEnv(process.env);
if (root) {
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));
}
