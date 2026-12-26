// Runs the real script against a fixture package whose `test` script is a small Node command, never the full suite.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeTempDir } from "./temp";

const SCRIPT = join(process.cwd(), "scripts", "check-test-leftovers.mjs");

function fixture(testSource: string) {
  const packageDir = makeTempDir("rf-fix-");
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name: "fixture", private: true, scripts: { test: "node fixture-test.cjs" } }),
  );
  writeFileSync(join(packageDir, "fixture-test.cjs"), testSource);
  return { packageDir, tmp: makeTempDir("rf-tmp-"), home: makeTempDir("rf-home-") };
}

function start({ packageDir, tmp, home }: ReturnType<typeof fixture>, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, [SCRIPT], {
    cwd: packageDir,
    env: { ...extraEnv, NODE_ENV: "test", PATH: process.env.PATH, HOME: home, TMPDIR: tmp },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const done = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
  return { child, done, output: () => output };
}

/** A zombie has stopped, but `process.kill(pid, 0)` still finds it until something reaps it. */
function isRunning(pid: number): boolean {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

describe("npm run test:leftovers", () => {
  it("is exposed in package.json", () => {
    const { scripts } = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
    expect(scripts["test:leftovers"]).toBe("node scripts/check-test-leftovers.mjs");
  });

  it("passes a clean run and removes its directory", async () => {
    const run = fixture("");
    const { code, output } = await start(run).done;

    expect(output).toContain("tests passed and nothing was left");
    expect(code).toBe(0);
    expect(readdirSync(run.tmp)).toEqual([]);
  });

  it("fails on leftovers, counts them by prefix and keeps the directory", async () => {
    const run = fixture(`
      const fs = require("node:fs");
      const path = require("node:path");
      const tmp = process.env.TMPDIR;
      for (const name of ["rf-app-aaa", "rf-app-bbb", "plain"]) fs.mkdirSync(path.join(tmp, name));
      fs.writeFileSync(path.join(tmp, "rf-app-aaa", "nested-name"), "nested-contents");
    `);
    const { code, output } = await start(run).done;

    const [kept, ...others] = readdirSync(run.tmp);
    expect(others).toEqual([]);
    expect(code).toBe(1);
    expect(output).toContain("3 entries were left in the temp directory, by prefix:\n  1 plain\n  2 rf-app\n");
    expect(output).toContain(`may hold sensitive data: ${join(run.tmp, kept)}`);
    expect(output).not.toMatch(/nested|aaa|bbb/);
    expect(existsSync(join(run.tmp, kept, "rf-app-aaa", "nested-name"))).toBe(true);
  });

  it("fails when the tests fail and still removes an empty directory", async () => {
    const run = fixture("process.exit(3);");
    const { code, output } = await start(run).done;

    expect(output).toContain("npm test failed (exit code 3)");
    expect(code).toBe(1);
    expect(readdirSync(run.tmp)).toEqual([]);
  });

  it("gives the tests a private TMPDIR and none of the caller's secrets or settings", async () => {
    const run = fixture(`
      const fs = require("node:fs");
      const { TMPDIR, NODE_DISABLE_COMPILE_CACHE, CLAUDE_CODE_OAUTH_TOKEN, RF_DATA_DIR } = process.env;
      console.log(JSON.stringify({
        TMPDIR, NODE_DISABLE_COMPILE_CACHE, CLAUDE_CODE_OAUTH_TOKEN, RF_DATA_DIR,
        mode: fs.statSync(TMPDIR).mode & 0o777,
      }));
    `);
    const { code, output } = await start(run, {
      CLAUDE_CODE_OAUTH_TOKEN: "dummy-token",
      RF_DATA_DIR: "dummy-dir",
    }).done;

    expect(code).toBe(0);
    const seen = JSON.parse(output.split("\n").find((line) => line.startsWith("{"))!);
    expect(seen).toEqual({ TMPDIR: expect.any(String), NODE_DISABLE_COMPILE_CACHE: "1", mode: 0o700 });
    expect(seen.TMPDIR.startsWith(join(run.tmp, "rf-lc-"))).toBe(true);
  });

  it("passes on VITEST_MAX_WORKERS, the switch to run the test files one at a time", async () => {
    const run = fixture('console.log("workers " + process.env.VITEST_MAX_WORKERS);');
    const { code, output } = await start(run, { VITEST_MAX_WORKERS: "1" }).done;

    expect(code).toBe(0);
    expect(output).toMatch(/^workers 1$/m);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("on %s stops the tests, cleans up and fails", async (signal) => {
    const run = fixture(`
      console.log("running " + process.pid);
      setTimeout(() => {}, 30000);
    `);
    const { child, done, output } = start(run);
    await expect.poll(output, { timeout: 10000 }).toMatch(/running \d+\n/);
    const pid = Number(/running (\d+)/.exec(output())![1]);
    child.kill(signal);
    const result = await done;

    expect(result.output).toContain(`the run was interrupted (${signal})`);
    expect(result.code).toBe(1);
    expect(readdirSync(run.tmp)).toEqual([]);
    expect(isRunning(pid)).toBe(false);
  });
});
