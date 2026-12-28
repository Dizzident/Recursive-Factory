import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { resolveRuntimeSessionSnapshotDir } from "@/lib/claude/runtime-session-log";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { MOCK_CLAUDE, closeTestHosts, killAndWait, startTestHost } from "./agent-host-harness";
import { assertNoLeftovers } from "./global-setup";
import { makeTempDir } from "./temp";

const root = resolve(__dirname, "..");
const mode = (path: string) => statSync(path).mode & 0o777;

describe("leftover check", () => {
  it("passes on an empty folder and on a tool's own cache", () => {
    const dir = makeTempDir("rf-guard-");
    expect(() => assertNoLeftovers(dir)).not.toThrow();
    mkdirSync(join(dir, "node-compile-cache"));
    expect(() => assertNoLeftovers(dir)).not.toThrow();
  });

  it("covers every folder it is given", () => {
    const [clean, leaky] = [makeTempDir("rf-guard-"), makeTempDir("rf-guard-")];
    mkdirSync(join(leaky, "rf-planted"));
    expect(() => assertNoLeftovers(clean, leaky)).toThrow(/^Tests left 1 entries in the temp folder: rf-planted$/);
  });

  it("reports the count and top-level names only, never what is inside", () => {
    const dir = makeTempDir("rf-guard-");
    mkdirSync(join(dir, "rf-planted"));
    writeFileSync(join(dir, "rf-planted", "nested-file-name"), "planted-file-contents");
    expect(() => assertNoLeftovers(dir)).toThrow(/^Tests left 1 entries in the temp folder: rf-planted$/);
  });

  it("fails, without the error's details, when the folder cannot be listed", () => {
    expect(() => assertNoLeftovers(join(makeTempDir("rf-guard-"), "missing"))).toThrow(
      /^The test temp folder could not be listed, so leftovers were not checked\.$/
    );
  });

  it("fails a real run that leaks, and still removes that run's temp root", () => {
    const outer = makeTempDir("rf-nested-");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")));
    const result = spawnSync(
      process.execPath,
      [join(root, "node_modules/vitest/vitest.mjs"), "run", "--config", join(root, "tests/fixtures/leftover-run/vitest.config.mts")],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...env, NODE_ENV: "test", VITEST: "1", TMPDIR: outer, NODE_DISABLE_COMPILE_CACHE: "1", NO_COLOR: "1" } as unknown as NodeJS.ProcessEnv
      }
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain("1 passed");
    expect(result.status, output).toBeGreaterThan(0);
    expect(output).toMatch(/Tests left 1 entries in the temp folder: rf-planted-\w+/);
    for (const hidden of ["nested-dir-name", "nested-file-name", "planted-file-contents"]) {
      expect(output).not.toContain(hidden);
    }
    expect(readdirSync(outer)).toEqual([]);
  }, 120_000);
});

describe("agent-host test files", () => {
  it("do not move TMPDIR or make temp folders the leftover check cannot account for", () => {
    const tests = resolve(root, "tests");
    const users = readdirSync(tests)
      .filter((name) => /\.tsx?$/.test(name))
      .filter((name) => name === "agent-host-harness.ts" || /["']\.\/agent-host-harness["']/.test(readFileSync(join(tests, name), "utf8")));
    expect(users).toContain("agent-host-core.test.ts");
    const hidesLeftovers = /\bmkdtem[p](?:Sync)?\s*\(|process\.env(?:\.TMPDIR|\[["']TMPDIR["']\])\s*=(?!=)/;
    expect(users.filter((name) => hidesLeftovers.test(readFileSync(join(tests, name), "utf8")))).toEqual([]);
  });
});

describe("temp folder of a test file", () => {
  it("is os.tmpdir() for its worker and the processes it spawns", () => {
    expect(basename(tmpdir())).toBe(`t${process.env.VITEST_WORKER_ID}`);
    expect(basename(dirname(tmpdir()))).toMatch(/^rf-run-/);
    const child = spawnSync(process.execPath, ["-p", "require('node:os').tmpdir()"], { encoding: "utf8" });
    expect(child.stdout.trim()).toBe(tmpdir());
  });

  it("is private, as are test directories and a test host's socket folder", async () => {
    // As root it can be passed through, never listed or written, by the project users the tests create.
    expect(mode(tmpdir())).toBe(process.getuid?.() === 0 ? 0o711 : 0o700);
    expect(mode(makeTempDir("rf-guard-"))).toBe(0o700);
    const host = await startTestHost();
    expect(mode(host.dir)).toBe(0o700);
    expect(mode(dirname(host.socketPath))).toBe(0o700);
  });
});

describe("stopping test hosts", () => {
  it("leaves alone a mock Claude process the host did not start", async () => {
    const bystander = spawn(process.execPath, [MOCK_CLAUDE], { env: { PATH: process.env.PATH, TMPDIR: tmpdir() } as unknown as NodeJS.ProcessEnv, stdio: "pipe" });
    try {
      const host = await startTestHost();
      await host.client.request({
        op: "start",
        runtimeSessionId: "rt-bystander",
        appSessionId: "s-1201",
        projectId: "p-recursive-core",
        cwd: host.dir,
        snapshotDir: resolveRuntimeSessionSnapshotDir(resolveRuntimeDataRoot(), "rt-bystander"),
        options: { claudeBinary: MOCK_CLAUDE },
        messageKind: "continuation",
        message: "hello"
      });
      await closeTestHosts();
      expect(bystander.exitCode).toBeNull();
      expect(bystander.signalCode).toBeNull();
    } finally {
      await killAndWait(bystander);
    }
    expect(bystander.signalCode).toBe("SIGKILL");
  });
});
