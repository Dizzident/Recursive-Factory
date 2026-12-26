// Used by vitest.config.ts, tests/global-setup.ts and tests/env-setup.ts. The last runs before tests/setup.ts and
// therefore before any app module is imported, so modules that read RF_* paths at load time see a temp directory
// instead of real data under /srv/recursive-factory.
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type Env = Record<string, string | undefined>;

export const HERMETIC_DEFAULTS: Record<string, { sub: string; isFile: boolean }> = {
  RF_DB_PATH: { sub: "data/app.db", isFile: true },
  RF_TEST_DB_PATH: { sub: "data/test.db", isFile: true },
  RF_RUNTIME_DATA_ROOT: { sub: "runtime-data", isFile: false },
  RF_SOURCE_CODE_ROOT: { sub: "code", isFile: false },
  RF_USER_HOME_ROOT: { sub: "homes", isFile: false },
  RF_LOG_DIR: { sub: "logs", isFile: false }
};

/** Where tests/global-setup.ts tells the workers that the temp root of this run is. */
export const RUN_DIR_VARIABLE = "RF_TEST_RUN_DIR";

/** As root, project users the tests create must pass through (not list) to their folders (tests/temp.ts PASSABLE_MODE). */
export const sharedDirMode = () => (process.getuid?.() === 0 ? 0o711 : 0o700);

/** The RF_* paths that are set (not blank) in `env`. */
export function suppliedPaths(env: Env): string[] {
  return Object.keys(HERMETIC_DEFAULTS).filter((name) => env[name]?.trim());
}

/**
 * Whether test files may run side by side. Not when the caller set an RF_* path: it is kept, so every worker would use
 * the same database or folder. Not as root either: the code under test then creates real users, and the account files
 * of the machine are one shared, locked resource. GitHub CI and the Docker test image are both, so they run serially.
 */
export function canRunFilesInParallel(env: Env, uid: number | undefined): boolean {
  return uid !== 0 && suppliedPaths(env).length === 0;
}

/**
 * Points every unset (empty after trim) RF_* path in `env` into `dir`, or into a fresh directory under os.tmpdir().
 * Returns that directory, or null when everything was already supplied. Externally supplied values are kept.
 */
export function applyHermeticEnv(env: Env, dir?: string): string | null {
  const supplied = suppliedPaths(env);
  const missing = Object.keys(HERMETIC_DEFAULTS).filter((name) => !supplied.includes(name));
  if (missing.length === 0) {
    return null;
  }
  const root = dir ?? mkdtempSync(join(tmpdir(), "rf-test-"));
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

/** The TMPDIR of each worker, directly below the run's temp root. */
export const WORKER_TMP = /^t\d+$/;

/**
 * Gives this worker its own TMPDIR (`t<id>`) and its own directory for the RF_* paths (`w<id>`) below the run's temp
 * root. Vitest starts a worker for each test file, so no two files share them. The id is VITEST_WORKER_ID, which is
 * used once per run: Vitest hands VITEST_POOL_ID to the next worker while the previous one may still be stopping.
 * The names are short because tests create Unix sockets below TMPDIR, and socket paths have a small length limit.
 */
export function applyWorkerEnv(env: Env, runDir: string): void {
  const id = env.VITEST_WORKER_ID;
  if (!id || !/^\d+$/.test(id)) {
    throw new Error("VITEST_WORKER_ID is not set, so this test worker cannot be given directories of its own.");
  }
  const makeDir = (name: string) => {
    const dir = join(runDir, name);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, sharedDirMode());
    return dir;
  };
  env.TMPDIR = makeDir(`t${id}`);
  applyHermeticEnv(env, makeDir(`w${id}`));
}
