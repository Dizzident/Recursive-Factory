// Runs before tests/setup.ts (see vitest.config.ts) and therefore before any app module is imported, so modules that
// read RF_* paths at load time see the per-run temp directory instead of real data under /srv/recursive-factory.
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const HERMETIC_DEFAULTS: Record<string, { sub: string; isFile: boolean }> = {
  RF_DB_PATH: { sub: "data/app.db", isFile: true },
  RF_TEST_DB_PATH: { sub: "data/test.db", isFile: true },
  RF_RUNTIME_DATA_ROOT: { sub: "runtime-data", isFile: false },
  RF_SOURCE_CODE_ROOT: { sub: "code", isFile: false },
  RF_USER_HOME_ROOT: { sub: "homes", isFile: false },
  RF_LOG_DIR: { sub: "logs", isFile: false }
};

/**
 * Points every unset (empty after trim) RF_* path in `env` at a fresh directory under os.tmpdir().
 * Returns that directory, or null when everything was already supplied. Externally supplied values are kept.
 */
export function applyHermeticEnv(env: Record<string, string | undefined>): string | null {
  const missing = Object.keys(HERMETIC_DEFAULTS).filter((name) => !env[name]?.trim());
  if (missing.length === 0) {
    return null;
  }
  const root = mkdtempSync(join(tmpdir(), "rf-test-"));
  for (const name of missing) {
    const { sub, isFile } = HERMETIC_DEFAULTS[name];
    const target = join(root, sub);
    mkdirSync(isFile ? dirname(target) : target, { recursive: true });
    env[name] = target;
  }
  // As root, file work in a project's home runs as that project's user, which must pass through (not list) to it.
  if (process.getuid?.() === 0 && missing.includes("RF_USER_HOME_ROOT")) {
    chmodSync(root, 0o711);
    chmodSync(env.RF_USER_HOME_ROOT as string, 0o711);
  }
  return root;
}

