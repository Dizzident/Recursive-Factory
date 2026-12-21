import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { getDefaultDbPath, getDefaultTestDbPath, resolveDatabasePath } from "@/lib/db/connection";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { HERMETIC_DEFAULTS, applyHermeticEnv } from "./env-setup-lib";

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
});
