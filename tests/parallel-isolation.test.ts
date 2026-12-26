import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { HERMETIC_DEFAULTS, applyWorkerEnv, canRunFilesInParallel } from "./env-setup-lib";
import setup from "./global-setup";
import { makeTempDir } from "./temp";

const root = resolve(__dirname, "..");
const NAMES = Object.keys(HERMETIC_DEFAULTS);

interface Report {
  seen: { database: string[]; codeRoot: string[]; tmpdir: string[] };
  paths: Record<string, string>;
  codeRoot: string;
}

describe("test files that run side by side", () => {
  it("each have their own database, source code root and other RF_* paths, and TMPDIR", () => {
    const outer = makeTempDir("rf-nested-");
    const meet = makeTempDir("rf-meet-");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(VITEST|RF_)/.test(name)));
    const result = spawnSync(
      process.execPath,
      [join(root, "node_modules/vitest/vitest.mjs"), "run", "--config", join(root, "tests/fixtures/parallel-run/vitest.config.mts")],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 90_000,
        env: { ...env, NODE_ENV: "test", VITEST: "1", TMPDIR: outer, PARALLEL_RUN_MEET_DIR: meet, NODE_DISABLE_COMPILE_CACHE: "1", NO_COLOR: "1" } as unknown as NodeJS.ProcessEnv
      }
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/Tests\s+2 passed \(2\)/);

    const [one, two] = ["one", "two"].map((side) => JSON.parse(readFileSync(join(meet, `report-${side}.json`), "utf8")) as Report);
    expect(one.seen).toEqual({ database: ["mark-one"], codeRoot: ["mark-one"], tmpdir: ["mark-one"] });
    expect(two.seen).toEqual({ database: ["mark-two"], codeRoot: ["mark-two"], tmpdir: ["mark-two"] });
    // The app used the path it was given, not a stored or built-in one.
    expect(one.codeRoot).toBe(one.paths.RF_SOURCE_CODE_ROOT);
    for (const name of ["TMPDIR", ...NAMES]) {
      expect(one.paths[name], name).toMatch(/\/rf-run-/);
      expect(two.paths[name], name).toMatch(/\/rf-run-/);
      expect(one.paths[name], name).not.toBe(two.paths[name]);
    }
    expect(readdirSync(outer)).toEqual([]);
  }, 100_000);

  it("get directories by worker id, which Vitest uses once per run, not by pool id", () => {
    const run = makeTempDir("rf-run-dir-");
    const env = (VITEST_WORKER_ID: string): Record<string, string | undefined> => ({ VITEST_WORKER_ID, VITEST_POOL_ID: "1" });
    const [first, second] = [env("1"), env("2")];
    applyWorkerEnv(first, run);
    applyWorkerEnv(second, run);
    for (const name of ["TMPDIR", ...NAMES]) {
      expect(first[name], name).not.toBe(second[name]);
      expect(first[name]!.startsWith(`${run}/`), name).toBe(true);
    }
    expect(dirname(first.TMPDIR!)).toBe(run);
    expect(() => applyWorkerEnv({ VITEST_POOL_ID: "1" }, run)).toThrow(/VITEST_WORKER_ID is not set/);
  });
});

describe("when test files must run one at a time", () => {
  it("is when the caller set an RF_* path, or as root", () => {
    expect(canRunFilesInParallel({}, 1000)).toBe(true);
    expect(canRunFilesInParallel({ RF_DB_PATH: " " }, 1000)).toBe(true);
    expect(canRunFilesInParallel({}, 0)).toBe(false);
    for (const name of NAMES) expect(canRunFilesInParallel({ [name]: "/explicit" }, 1000), name).toBe(false);
  });

  it("refuses a run that shares a caller's RF_* path between workers", () => {
    const saved = NAMES.map((name) => [name, process.env[name]] as const);
    try {
      for (const name of NAMES) delete process.env[name];
      process.env.RF_TEST_DB_PATH = "/explicit/test.db";
      const run = (maxWorkers: number) => setup({ config: { maxWorkers } });
      expect(() => run(2)).toThrow(/RF_TEST_DB_PATH.*one at a time/s);
      run(1)();
      delete process.env.RF_TEST_DB_PATH;
      run(2)();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
