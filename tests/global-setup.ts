// Runs once in the main vitest process: creates the per-run temp dir, exports the RF_* paths (workers inherit
// process.env) and removes only that directory afterwards. tests/env-setup.ts is the per-worker safety net.
import { rmSync } from "node:fs";

import { applyHermeticEnv } from "./env-setup-lib";

export default function setup(): () => void {
  const root = applyHermeticEnv(process.env);
  return () => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
  };
}
