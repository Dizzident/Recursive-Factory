import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { getDefaultDbPath, getDefaultTestDbPath, resolveDatabasePath } from "@/lib/db/connection";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { HERMETIC_DEFAULTS, RUN_DIR_VARIABLE, applyHermeticEnv, applyWorkerEnv } from "./env-setup-lib";
import setup from "./global-setup";

const NAMES = Object.keys(HERMETIC_DEFAULTS);
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("hermetic test environment", () => {
  it("points every unset (or blank) RF_* path under os.tmpdir()", () => {
    const env: Record<string, string | undefined> = { RF_LOG_DIR: "   " };
    const root = applyHermeticEnv(env)!;
    created.push(root);
    expect(resolve(root).startsWith(resolve(tmpdir()))).toBe(true);
    for (const name of NAMES) {
      expect(env[name], name).toBeTruthy();
      expect(resolve(env[name]!).startsWith(resolve(root)), name).toBe(true);
    }
    expect(env.RF_DB_PATH).not.toBe(env.RF_TEST_DB_PATH);
  });

  it("respects explicit values and creates nothing when all are supplied", () => {
    const supplied = Object.fromEntries(NAMES.map((name) => [name, `/explicit/${name}`])) as Record<string, string | undefined>;
    expect(applyHermeticEnv(supplied)).toBeNull();
    expect(supplied.RF_DB_PATH).toBe("/explicit/RF_DB_PATH");

    const partial: Record<string, string | undefined> = { RF_DB_PATH: "/explicit/app.db" };
    const root = applyHermeticEnv(partial)!;
    created.push(root);
    expect(partial.RF_DB_PATH).toBe("/explicit/app.db");
    expect(partial.RF_TEST_DB_PATH!.startsWith(root)).toBe(true);
    expect(existsSync(join(root, "data"))).toBe(true);
  });

  it("keeps the app and test databases on different files in this run", () => {
    expect(getDefaultDbPath()).not.toBe(getDefaultTestDbPath());
    expect(resolveDatabasePath()).toBe(getDefaultTestDbPath());
    expect(resolveRuntimeDataRoot()).toBe(process.env.RF_RUNTIME_DATA_ROOT!.trim());
  });

  it("runs inside the per-run temp root", () => {
    expect(tmpdir().split(sep).some((part) => part.startsWith("rf-run-"))).toBe(true);
  });

  it("fails on a leftover, still removes every temp directory of the run and restores the environment", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rf-scratch-"));
    created.push(scratch);
    const saved = [...NAMES, "TMPDIR", RUN_DIR_VARIABLE].map((name) => [name, process.env[name]] as const);
    try {
      for (const name of [...NAMES, RUN_DIR_VARIABLE]) {
        delete process.env[name];
      }
      process.env.TMPDIR = scratch;
      const teardown = setup();
      // What a test that never cleans up after itself leaves behind: in the run's own temp folder and in a worker's.
      mkdtempSync(join(tmpdir(), "rf-leftover-"));
      const worker: Record<string, string | undefined> = { VITEST_WORKER_ID: "7" };
      applyWorkerEnv(worker, process.env[RUN_DIR_VARIABLE]!);
      mkdtempSync(join(worker.TMPDIR!, "rf-worker-"));
      expect(teardown).toThrow(/left 2 entries.*rf-leftover-\w+, rf-worker-/);

      expect(readdirSync(scratch).filter((entry) => entry.startsWith("rf-"))).toEqual([]);
      expect(process.env.TMPDIR).toBe(scratch);
      for (const name of [...NAMES, RUN_DIR_VARIABLE]) {
        expect(process.env[name], name).toBeUndefined();
      }
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });
});
