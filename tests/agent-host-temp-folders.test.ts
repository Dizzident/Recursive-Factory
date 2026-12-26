// The agent host's private temp folder per conversation: what is made, what reaches the process, and when a folder is
// reused. Every root is inside a temp directory of the test; nothing is made under /run.
import { spawn } from "node:child_process";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const logged: Array<[string, string, unknown]> = vi.hoisted(() => []);
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  return {
    ...actual,
    getLogger: (scope: string) => {
      const logger = actual.getLogger(scope);
      const note = (level: string) => (message: string, meta?: unknown) => void logged.push([level, message, meta]);
      return { ...logger, debug: note("debug"), info: note("info"), warn: note("warn"), error: note("error") };
    }
  };
});

import type { HostSessionInfo } from "@/lib/agent-host/protocol";
import { TempFolderError, createTempFolder, newTempName, prepareTempRoot, safeTempError } from "@/lib/agent-host/temp-folders";
import type { TempRecord } from "@/lib/agent-host/temp-folders";
import { resolveRuntimeSessionSnapshotDir } from "@/lib/claude/runtime-session-log";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { MOCK_CLAUDE, startTestHost, waitUntil } from "./agent-host-harness";
import type { TestHost } from "./agent-host-harness";
import { makePassableTempDir, makeTempDir } from "./temp";

const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;
const isRoot = uid === 0;

/** The environment of every spawned conversation process. The uid switch is dropped so a test can fake the identity. */
const environments: NodeJS.ProcessEnv[] = [];
const spawnImpl = ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
  environments.push(options.env!);
  const rest = { ...options };
  delete rest.uid;
  delete rest.gid;
  return spawn(command, args, rest);
}) as never;
const lastTmpdir = () => environments[environments.length - 1].TMPDIR;

let counter = 0;
function conversation() {
  counter += 1;
  const runtimeSessionId = `rt-temp-${process.pid}-${counter}`;
  return { runtimeSessionId, snapshotDir: resolveRuntimeSessionSnapshotDir(resolveRuntimeDataRoot(), runtimeSessionId), cwd: makeTempDir("rf-temp-cwd-") };
}

function start(host: TestHost, c: ReturnType<typeof conversation>, extra: Record<string, unknown> = {}) {
  return host.client.request<HostSessionInfo>({
    op: "start",
    runtimeSessionId: c.runtimeSessionId,
    appSessionId: "s-1",
    projectId: "p-temp",
    cwd: c.cwd,
    snapshotDir: c.snapshotDir,
    options: { claudeBinary: MOCK_CLAUDE },
    message: "hello",
    ...extra
  });
}

const stop = (host: TestHost, c: { runtimeSessionId: string }) => host.client.request({ op: "stop", runtimeSessionId: c.runtimeSessionId });

async function withRoot(overrides: Parameters<typeof startTestHost>[0] = {}) {
  const root = join(makePassableTempDir("rf-temp-root-"), "rft");
  const host = await startTestHost({ tempRoot: root, spawnImpl, ...overrides });
  return { host, root };
}

const records = (host: TestHost): TempRecord[] => Object.values(JSON.parse(readFileSync(host.statePath, "utf8")).tempFolders ?? {});
const mode = (path: string) => lstatSync(path).mode & 0o7777;

beforeEach(() => {
  environments.length = 0;
  logged.length = 0;
});

describe("temp root and folders", () => {
  it("makes the root 0711 and each folder 0700 with a random 32-hex name, whatever the umask", () => {
    const root = join(makePassableTempDir("rf-temp-root-"), "rft");
    const previous = process.umask(0o077);
    try {
      prepareTempRoot(root, uid);
      prepareTempRoot(root, uid);
      const record = { name: newTempName(), runtimeSessionId: "r", appSessionId: "s", projectId: "p", uid, gid };
      const path = createTempFolder(root, record);
      expect(mode(root)).toBe(0o711);
      expect(mode(path)).toBe(0o700);
      expect(basename(path)).toMatch(/^[0-9a-f]{32}$/);
      expect(lstatSync(path).uid).toBe(uid);
      expect(newTempName()).not.toBe(newTempName());
    } finally {
      process.umask(previous);
    }
  });

  it.skipIf(!isRoot)("gives the folder to the project's user while the root stays root's (root only)", () => {
    const root = join(makePassableTempDir("rf-temp-root-"), "rft");
    prepareTempRoot(root, 0);
    const path = createTempFolder(root, { name: newTempName(), runtimeSessionId: "r", appSessionId: "s", projectId: "p", uid: 65534, gid: 65534 });
    expect(lstatSync(path)).toMatchObject({ uid: 65534, gid: 65534 });
    expect(lstatSync(root).uid).toBe(0);
  });

  it("does not take over an existing folder", () => {
    const root = makePassableTempDir("rf-temp-root-");
    const record = { name: newTempName(), runtimeSessionId: "r", appSessionId: "s", projectId: "p", uid, gid };
    mkdirSync(join(root, record.name));
    expect(() => createTempFolder(root, record)).toThrow(/EEXIST/);
  });

  it("removes the new folder again when it cannot be given to the user", () => {
    const root = makePassableTempDir("rf-temp-root-");
    expect(() => createTempFolder(root, { name: newTempName(), runtimeSessionId: "r", appSessionId: "s", projectId: "p", uid: 2 ** 32, gid })).toThrow();
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a root that is a file, has another owner or another mode, or is a link", () => {
    const dir = makePassableTempDir("rf-temp-bad-");
    const file = join(dir, "file");
    writeFileSync(file, "");
    chmodSync(file, 0o711);
    expect(() => prepareTempRoot(file, uid)).toThrow(TempFolderError);

    const good = join(dir, "good");
    prepareTempRoot(good, uid);
    expect(() => prepareTempRoot(good, uid + 1)).toThrow(TempFolderError);

    const open = join(dir, "open");
    mkdirSync(open);
    chmodSync(open, 0o755);
    expect(() => prepareTempRoot(open, uid)).toThrow(TempFolderError);
    expect(mode(open)).toBe(0o755);

    const link = join(dir, "link");
    symlinkSync(good, link);
    expect(() => prepareTempRoot(link, uid)).toThrow(TempFolderError);
  });

  it("keeps only the name and code of an error", () => {
    const error = Object.assign(new Error("cannot open /secret/path"), { code: "EACCES" });
    const safe = safeTempError(error);
    expect([safe.name, safe.message, safe.stack]).toEqual(["Error", "EACCES", undefined]);
    expect(safeTempError(Object.assign(new Error("x"), { name: "/secret/path", code: "a b" })).message).toBe("unknown");
    expect(safeTempError(Object.assign(new Error("x"), { name: "/secret/path" })).name).toBe("unknown");
    expect(safeTempError("/secret/path").message).toBe("unknown");
  });
});

describe("agent host: the conversation's temp folder", () => {
  it("sets TMPDIR to a private folder, over an inherited and a requested one", async () => {
    const { host, root } = await withRoot();
    const c = conversation();
    await start(host, c, { env: { TMPDIR: "/requested" } });
    const tmp = lastTmpdir()!;
    expect(dirname(tmp)).toBe(root);
    expect(mode(tmp)).toBe(0o700);
    expect(records(host)).toEqual([{ name: basename(tmp), runtimeSessionId: c.runtimeSessionId, appSessionId: "s-1", projectId: "p-temp", uid, gid }]);
  });

  it("leaves the environment as it was without a root", async () => {
    const host = await startTestHost({ spawnImpl });
    await start(host, conversation(), { env: { TMPDIR: "/requested" } });
    expect(lastTmpdir()).toBe("/requested");
    expect(records(host)).toEqual([]);
    expect(logged.filter(([level]) => level === "warn")).toEqual([]);
    expect((await host.client.status()).tempFolders).toBeUndefined();
  });

  it("starts without TMPDIR and warns, without a path, when the root is not right", async () => {
    const dir = makePassableTempDir("rf-temp-bad-");
    const root = join(dir, "rft");
    mkdirSync(root);
    chmodSync(root, 0o755);
    const host = await startTestHost({ tempRoot: root, spawnImpl });
    await start(host, conversation(), { env: { TMPDIR: "/requested" } });
    expect(lastTmpdir()).toBe("/requested");
    expect(readdirSync(root)).toEqual([]);
    const warning = logged.find(([level, message]) => level === "warn" && message.includes("without a private temp folder"));
    expect(warning).toBeTruthy();
    expect(JSON.stringify(warning)).not.toContain(dir);
  });

  it("saves the record before it makes the folder, and makes none when that fails", async () => {
    const root = join(makePassableTempDir("rf-temp-root-"), "rft");
    const statePath = join(makeTempDir("rf-temp-state-"), "state.json");
    // A directory where the state file should be: every save fails.
    mkdirSync(statePath);
    const host = await startTestHost({ tempRoot: root, statePath, spawnImpl });
    await start(host, conversation(), { env: { TMPDIR: "/requested" } });
    expect(lastTmpdir()).toBe("/requested");
    expect(readdirSync(root)).toEqual([]);
    expect((await host.client.status()).tempFolders).toEqual([]);
  });

  it("forgets the record of a folder it could not make", async () => {
    const { host, root } = await withRoot({ resolveIdentity: () => ({ uid: 2 ** 32, gid }) });
    await start(host, conversation(), { env: { TMPDIR: "/requested" } });
    expect(lastTmpdir()).toBe("/requested");
    expect(readdirSync(root)).toEqual([]);
    expect(records(host)).toEqual([]);
  });

  it("reuses the folder on resume and after a restart, and gives another conversation its own", async () => {
    const { host } = await withRoot();
    const a = conversation();
    await start(host, a);
    const first = lastTmpdir();
    await waitUntil(async () => (await host.client.status(a.runtimeSessionId)).sessions[0].state === "idle", 5000, "idle");
    await host.client.request({ op: "pause", runtimeSessionId: a.runtimeSessionId });
    const next = await host.restart();
    await next.client.request({ op: "resume", runtimeSessionId: a.runtimeSessionId });
    expect(lastTmpdir()).toBe(first);
    await start(next, conversation());
    expect(lastTmpdir()).not.toBe(first);
    expect(records(next)).toHaveLength(2);
  });

  it("makes a new folder when the recorded one is gone", async () => {
    const { host } = await withRoot();
    const c = conversation();
    await start(host, c);
    const first = lastTmpdir()!;
    await stop(host, c);
    rmSync(first, { recursive: true });
    await start(host, c);
    expect(lastTmpdir()).not.toBe(first);
    expect(existsSync(lastTmpdir()!)).toBe(true);
  });

  it("does not reuse a link in place of the recorded folder", async () => {
    const { host } = await withRoot();
    const c = conversation();
    await start(host, c);
    const first = lastTmpdir()!;
    await stop(host, c);
    rmSync(first, { recursive: true });
    symlinkSync(makeTempDir("rf-temp-elsewhere-"), first);
    await start(host, c);
    expect(lastTmpdir()).not.toBe(first);
  });

  it("does not hand a folder to another project's conversation or another user", async () => {
    let identity = { uid, gid };
    const { host } = await withRoot({ resolveIdentity: () => identity });
    const c = conversation();
    await start(host, c);
    const first = lastTmpdir();
    await stop(host, c);
    await start(host, c, { projectId: "p-other" });
    expect(lastTmpdir()).not.toBe(first);

    const d = conversation();
    await start(host, d);
    const mine = lastTmpdir();
    await stop(host, d);
    identity = { uid: uid + 1, gid };
    await start(host, d);
    expect(lastTmpdir()).not.toBe(mine);
  });

  it("files every folder of a conversation under its current app session", async () => {
    const { host } = await withRoot();
    const c = conversation();
    await start(host, c);
    await stop(host, c);
    await start(host, c, { projectId: "p-other" });
    await stop(host, c);
    await start(host, c, { appSessionId: "s-2", projectId: "p-other" });
    expect(records(host).map((record) => record.appSessionId)).toEqual(["s-2", "s-2"]);
  });
});
