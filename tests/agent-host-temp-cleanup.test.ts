// Removal of the conversations' temp folders: the host's refusals, the removal as the folder's user, and the app's
// decision that a session ended. Every root is inside a temp directory of the test; nothing is made under /run.
import { spawn } from "node:child_process";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

import { HostUnreachable } from "@/lib/agent-host/client";
import type { HostClient } from "@/lib/agent-host/client";
import type { HostSessionInfo, HostTempFolder } from "@/lib/agent-host/protocol";
import { reconcileHost } from "@/lib/agent-host/reconcile";
import { cleanUpTempFolders, resetTempCleanupForTests } from "@/lib/agent-host/temp-cleanup";
import { createTempFolder, newTempName, prepareTempRoot, removeTempFolder } from "@/lib/agent-host/temp-folders";
import type { TempRecord } from "@/lib/agent-host/temp-folders";
import { resolveRuntimeSessionSnapshotDir } from "@/lib/claude/runtime-session-log";
import { getDb } from "@/lib/db/connection";
import { transitionSessionStatus } from "@/lib/mock-db";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { PROJECT, executingSession } from "./autonomy-helpers";
import { MOCK_CLAUDE, startTestHost, waitUntil } from "./agent-host-harness";
import type { TestHost } from "./agent-host-harness";
import { makePassableTempDir, makeTempDir } from "./temp";

const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;
const isRoot = uid === 0;
/** The folder's user: another user than the host's when the tests run as root, as in production. */
const USER = isRoot ? { uid: 65534, gid: 65534 } : { uid, gid };

beforeEach(() => {
  logged.length = 0;
  resetTempCleanupForTests();
});

function folder(extra: Partial<TempRecord> = {}) {
  const root = join(makePassableTempDir("rf-temp-root-"), "rft");
  prepareTempRoot(root, uid);
  const record: TempRecord = { name: newTempName(), runtimeSessionId: "r", appSessionId: "s", projectId: "p", ...USER, ...extra };
  const path = createTempFolder(root, record);
  return { root, record, path };
}

/** Makes a path the folder user's, as the files of its conversation are. */
function own(path: string) {
  if (isRoot) chownSync(path, USER.uid, USER.gid);
}

/** Fixed names, not `newTempName`'s: what the host makes now, and what it made before it-1015. */
const NAME = "0123456789abcdef";
const OLD_NAME = "0123456789abcdef0123456789abcdef";

describe("removing one temp folder", () => {
  it("removes files and locked sub folders, and leaves what a link inside points at", async () => {
    const { root, record, path } = folder();
    const outside = makePassableTempDir("rf-temp-outside-");
    const target = join(outside, "kept.txt");
    writeFileSync(target, "kept");
    chmodSync(target, 0o400);
    const locked = join(outside, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    own(outside);
    own(target);
    own(locked);

    const sub = join(path, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "file"), "x");
    symlinkSync(target, join(path, "file-link"));
    symlinkSync(locked, join(sub, "dir-link"));
    own(sub);
    own(join(sub, "file"));
    chmodSync(sub, 0o000);

    await removeTempFolder(root, uid, record);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("kept");
    expect(lstatSync(target).mode & 0o777).toBe(0o400);
    expect(lstatSync(locked).mode & 0o777).toBe(0o500);
  });

  it("counts a folder that is already gone as removed", async () => {
    const { root, record } = folder();
    await removeTempFolder(root, uid, record);
    await expect(removeTempFolder(root, uid, record)).resolves.toBeUndefined();
  });

  it.each([
    ["16 characters", NAME],
    ["32 characters, made by an older host", OLD_NAME]
  ])("removes a folder with a name of %s, and counts it as removed when it is gone", async (_name, name) => {
    const { root, record, path } = folder({ name });
    writeFileSync(join(path, "file"), "x");
    own(join(path, "file"));
    await removeTempFolder(root, uid, record);
    expect(existsSync(path)).toBe(false);
    await expect(removeTempFolder(root, uid, record)).resolves.toBeUndefined();
  });

  // Each name leads to a folder of the right user with a file in it, so that no later check in `removeTempFolder` stops
  // the removal. For the path out of the root the delete helper would refuse too, with another error.
  it.each([
    ["15 characters", "a".repeat(15)],
    ["17 characters", "a".repeat(17)],
    ["24 characters", "a".repeat(24)],
    ["31 characters", "a".repeat(31)],
    ["33 characters", "a".repeat(33)],
    ["uppercase hex", NAME.toUpperCase()],
    ["a letter that is not hex", `${NAME.slice(1)}g`],
    ["a newline after a valid name", `${NAME}\n`],
    ["a path out of the root", "../victim"]
  ])("refuses a record name with %s", async (_name, name) => {
    const { root, record, path } = folder({ name });
    writeFileSync(join(path, "file"), "x");
    own(join(path, "file"));
    await expect(removeTempFolder(root, uid, record)).rejects.toThrow("bad_name");
    expect(readdirSync(path)).toEqual(["file"]);
  });

  it.each([
    ["is empty", ""],
    ["goes back up after a valid name", `${NAME}/..`]
  ])("refuses a record name that %s, which would be the root itself", async (_name, name) => {
    const { root, record, path } = folder({ name: NAME });
    writeFileSync(join(path, "file"), "x");
    own(join(path, "file"));
    await expect(removeTempFolder(root, uid, { ...record, name })).rejects.toThrow("bad_name");
    expect(readdirSync(path)).toEqual(["file"]);
  });

  it("refuses a root that is no longer as it was made", async () => {
    const { root, record, path } = folder();
    chmodSync(root, 0o755);
    await expect(removeTempFolder(root, uid, record)).rejects.toThrow("bad_root");
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a link in place of the folder", async () => {
    const { root, record } = folder();
    const other = folder({ name: newTempName() });
    const linked = { ...record, name: newTempName() };
    symlinkSync(other.path, join(root, linked.name));
    await expect(removeTempFolder(root, uid, linked)).rejects.toThrow("not_a_folder");
    expect(existsSync(other.path)).toBe(true);
  });

  it.each([
    ["root as its user", { uid: 0 }],
    ["root's group", { gid: 0 }],
    ["no group", { gid: undefined as unknown as number }]
  ])("deletes nothing for a record with %s", async (_name, patch) => {
    const { root, record, path } = folder();
    writeFileSync(join(path, "file"), "x");
    own(join(path, "file"));
    await expect(removeTempFolder(root, uid, { ...record, ...patch })).rejects.toThrow("root_user");
    expect(readdirSync(path)).toEqual(["file"]);
  });

  it("refuses a folder of another user than the recorded one", async () => {
    const { root, record, path } = folder();
    await expect(removeTempFolder(root, uid, { ...record, uid: record.uid + 1 })).rejects.toThrow("wrong_owner");
    expect(existsSync(path)).toBe(true);
  });
});

/** The mock CLI runs as the tests' own user: it need not reach the repository as the folder's user. */
const spawnImpl = ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
  const rest = { ...options };
  delete rest.uid;
  delete rest.gid;
  return spawn(command, args, rest);
}) as never;

let counter = 0;
/** A conversation the host ran in a root of its own and then stopped, with a file in its temp folder. */
async function endedConversation(overrides: Parameters<typeof startTestHost>[0] = {}, options: { stop?: boolean; appSessionId?: string } = {}) {
  counter += 1;
  const runtimeSessionId = `rt-clean-${process.pid}-${counter}`;
  const root = join(makePassableTempDir("rf-temp-root-"), "rft");
  const resolveIdentity = vi.fn(() => ({ ...USER }));
  const host = await startTestHost({ tempRoot: root, resolveIdentity, spawnImpl, ...overrides });
  await host.client.request({
    op: "start",
    runtimeSessionId,
    appSessionId: options.appSessionId ?? "s-1",
    projectId: PROJECT,
    cwd: makeTempDir("rf-temp-cwd-"),
    snapshotDir: resolveRuntimeSessionSnapshotDir(resolveRuntimeDataRoot(), runtimeSessionId),
    options: { claudeBinary: MOCK_CLAUDE },
    message: "hello"
  });
  await waitUntil(async () => (await host.client.status(runtimeSessionId)).sessions[0].state === "idle", 5000, "idle");
  if (options.stop !== false) await host.client.request({ op: "stop", runtimeSessionId });
  const path = join(root, readdirSync(root)[0]);
  writeFileSync(join(path, "file"), "x");
  own(join(path, "file"));
  return { host, root, path, runtimeSessionId, resolveIdentity };
}

const remove = (host: TestHost, runtimeSessionId: string, projectId = PROJECT) => host.client.removeTemp(runtimeSessionId, projectId);
const records = (host: TestHost): TempRecord[] => Object.values(JSON.parse(readFileSync(host.statePath, "utf8")).tempFolders ?? {});
const forgotten = (host: TestHost) => waitUntil(() => records(host).length === 0, 5000, "the record to be dropped");
const failed = (host: TestHost) => waitUntil(() => Boolean(records(host)[0]?.failedAt), 5000, "the failure to be recorded");

/** A removal the test finishes itself. */
function deferred() {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  return { removeTemp: vi.fn(() => done), finish };
}

describe("agent host: remove_temp", () => {
  it("removes an ended conversation's folder and record, without making its user again", async () => {
    const { host, path, runtimeSessionId, resolveIdentity } = await endedConversation();
    resolveIdentity.mockClear();
    expect((await host.client.status()).tempFolders).toEqual([{ runtimeSessionId, appSessionId: "s-1", projectId: PROJECT }]);
    await expect(remove(host, runtimeSessionId)).resolves.toEqual({ started: 1 });
    await forgotten(host);
    expect(existsSync(path)).toBe(false);
    expect(resolveIdentity).not.toHaveBeenCalled();
    await expect(remove(host, runtimeSessionId)).resolves.toEqual({ started: 0 });
  });

  it("removes a folder that an older host recorded under a 32-character name", async () => {
    const { host, root, path, runtimeSessionId } = await endedConversation();
    await host.close();
    const old = join(dirname(path), OLD_NAME);
    renameSync(path, old);
    const state = JSON.parse(readFileSync(host.statePath, "utf8"));
    const [record] = Object.values(state.tempFolders) as TempRecord[];
    state.tempFolders = { [OLD_NAME]: { ...record, name: OLD_NAME } };
    writeFileSync(host.statePath, JSON.stringify(state));

    const next = await startTestHost({ dir: host.dir, tempRoot: root });
    expect(records(next).map(({ name }) => name)).toEqual([OLD_NAME]);
    await expect(remove(next, runtimeSessionId)).resolves.toEqual({ started: 1 });
    await waitUntil(() => !existsSync(old), 5000, "the folder to go");
    await forgotten(next);
    expect(logged.filter(([, message]) => message === "could not remove a temp folder")).toEqual([]);
    // Nothing is left to ask for: neither the app's next pass nor a restart tries again.
    expect((await next.client.status()).tempFolders).toEqual([]);
    await expect(remove(next, runtimeSessionId)).resolves.toEqual({ started: 0 });
  });

  it("refuses an unknown conversation", async () => {
    const { host } = await endedConversation();
    await expect(remove(host, "rt-unknown")).rejects.toMatchObject({ hostCode: "not_found" });
  });

  it("refuses when the host has no temp root", async () => {
    const { host, runtimeSessionId, path } = await endedConversation();
    const next = await host.restart({ tempRoot: undefined });
    await expect(remove(next, runtimeSessionId)).rejects.toThrow("no temp folders");
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a project other than the recorded one", async () => {
    const { host, runtimeSessionId, path } = await endedConversation();
    await expect(remove(host, runtimeSessionId, "p-other")).rejects.toThrow("another project");
    expect(existsSync(path)).toBe(true);
  });

  it("removes only that conversation's folder", async () => {
    const { host, root, runtimeSessionId, path } = await endedConversation();
    const other = { name: newTempName(), runtimeSessionId: "rt-neighbour", appSessionId: "s-2", projectId: PROJECT, ...USER };
    const neighbour = createTempFolder(root, other);
    const state = JSON.parse(readFileSync(host.statePath, "utf8"));
    state.tempFolders[other.name] = other;
    await host.close();
    writeFileSync(host.statePath, JSON.stringify(state));
    const next = await startTestHost({ dir: host.dir, tempRoot: root });
    await remove(next, runtimeSessionId);
    await waitUntil(() => !existsSync(path), 5000, "the folder to go");
    expect(existsSync(neighbour)).toBe(true);
    expect((await next.client.status()).tempFolders).toEqual([{ runtimeSessionId: "rt-neighbour", appSessionId: "s-2", projectId: PROJECT }]);
  });

  it("refuses a conversation with a live process", async () => {
    const { host, runtimeSessionId, path } = await endedConversation({}, { stop: false });
    await expect(remove(host, runtimeSessionId)).rejects.toThrow("running or paused");
    expect(existsSync(path)).toBe(true);
  });

  // The three conditions overlap for a running conversation, so each is reached alone through the host's own record.
  it.each([
    ["a process, whatever its state says", "exited", true],
    ["a starting state", "starting", false],
    ["a running state", "running", false],
    ["an idle state", "idle", false],
    ["a paused state", "paused", false]
  ])("refuses a conversation with %s", async (_name, state, withProcess) => {
    const { host, runtimeSessionId, path } = await endedConversation();
    const session = (host.host as unknown as { sessions: Map<string, { info: { state: string }; manager?: unknown }> }).sessions.get(runtimeSessionId)!;
    session.info.state = state;
    session.manager = withProcess ? { stop: async () => undefined } : undefined;
    await expect(remove(host, runtimeSessionId)).rejects.toThrow("running or paused");
    expect(existsSync(path)).toBe(true);
    session.manager = undefined;
  });

  it("does not start a second removal while one runs", async () => {
    const { removeTemp, finish } = deferred();
    const { host, runtimeSessionId } = await endedConversation({ removeTemp });
    await remove(host, runtimeSessionId);
    await expect(remove(host, runtimeSessionId)).rejects.toThrow("already being removed");
    expect(removeTemp).toHaveBeenCalledTimes(1);
    finish();
    await forgotten(host);
  });

  it("writes nothing for a removal that ends after the host closed", async () => {
    const { removeTemp, finish } = deferred();
    const { host, runtimeSessionId } = await endedConversation({ removeTemp });
    await remove(host, runtimeSessionId);
    await host.close();
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(records(host)).toHaveLength(1);
  });

  it("gives a resumed conversation a new folder while its old one is being removed", async () => {
    const { removeTemp, finish } = deferred();
    const { host, root, runtimeSessionId } = await endedConversation({ removeTemp });
    await remove(host, runtimeSessionId);
    await host.client.request({ op: "resume", runtimeSessionId });
    expect(readdirSync(root)).toHaveLength(2);
    finish();
    await waitUntil(() => records(host).length === 1, 5000, "the old record to be dropped");
  });

  it("waits 10 minutes after a failure, also across a restart, logs no path and then succeeds", async () => {
    let time = Date.parse("2030-01-01T00:00:00Z");
    const removeTemp = vi.fn(async () => {
      throw Object.assign(new Error("EACCES: /secret/path"), { code: "EACCES" });
    });
    const { host, runtimeSessionId, path } = await endedConversation({ removeTemp, now: () => time });
    await remove(host, runtimeSessionId);
    await failed(host);
    const warning = logged.find(([, message]) => message === "could not remove a temp folder")!;
    expect(warning[2]).toEqual({ projectId: PROJECT, sessionId: "s-1", runtimeSessionId, error: { name: "Error", message: "EACCES", stack: undefined } });
    expect(JSON.stringify(logged)).not.toContain("/secret/path");

    time += 10 * 60_000 - 1;
    await expect(remove(host, runtimeSessionId)).rejects.toThrow("less than 10 minutes");
    const next = await host.restart({ removeTemp: undefined, now: () => time });
    await expect(remove(next, runtimeSessionId)).rejects.toThrow("less than 10 minutes");
    expect(removeTemp).toHaveBeenCalledTimes(1);
    time += 1;
    await expect(remove(next, runtimeSessionId)).resolves.toEqual({ started: 1 });
    await forgotten(next);
    expect(existsSync(path)).toBe(false);
  });

  it("keeps waiting when the time of the failure cannot be read", async () => {
    const { host, root, runtimeSessionId, path } = await endedConversation();
    const state = JSON.parse(readFileSync(host.statePath, "utf8"));
    for (const record of Object.values(state.tempFolders) as TempRecord[]) record.failedAt = "unreadable";
    await host.close();
    writeFileSync(host.statePath, JSON.stringify(state));
    const next = await startTestHost({ dir: host.dir, tempRoot: root });
    await expect(remove(next, runtimeSessionId)).rejects.toThrow("less than 10 minutes");
    expect(existsSync(path)).toBe(true);
  });

  it("gives a resumed conversation a new folder after a failed removal", async () => {
    const removeTemp = vi.fn(async () => {
      throw new Error("no");
    });
    const { host, root, runtimeSessionId } = await endedConversation({ removeTemp });
    await remove(host, runtimeSessionId);
    await failed(host);
    await host.client.request({ op: "resume", runtimeSessionId });
    expect(readdirSync(root)).toHaveLength(2);
  });

  it("removes a folder again after a restart interrupted its removal", async () => {
    const { removeTemp } = deferred();
    const { host, runtimeSessionId, path } = await endedConversation({ removeTemp });
    await remove(host, runtimeSessionId);
    const next = await host.restart({ removeTemp: undefined });
    await expect(remove(next, runtimeSessionId)).resolves.toEqual({ started: 1 });
    await forgotten(next);
    expect(existsSync(path)).toBe(false);
  });
});

function fake() {
  const removeTemp = vi.fn(async (_runtimeSessionId: string, _projectId: string) => ({ started: 1 }));
  return { removeTemp, client: { removeTemp } as unknown as HostClient };
}

function listing(tempFolders: HostTempFolder[], state = "exited") {
  return { sessions: tempFolders.map((folder) => ({ runtimeSessionId: folder.runtimeSessionId, state }) as HostSessionInfo), tempFolders };
}

const of = (appSessionId: string, projectId = PROJECT, runtimeSessionId = "rt-a"): HostTempFolder => ({ runtimeSessionId, appSessionId, projectId });

/** Passes over a day of the clock: no amount of time makes a folder removable without a row that says so. */
async function passes(client: HostClient, status: ReturnType<typeof listing>) {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (const minute of [0, 1, 2, 9, 10, 11, 12, 60, 24 * 60]) {
      vi.setSystemTime(Date.parse("2030-01-01T00:00:00Z") + minute * 60_000);
      await cleanUpTempFolders(client, status);
    }
  } finally {
    vi.useRealTimers();
  }
}

const kept = () => logged.filter(([, message]) => message === "temp folder kept");

describe("app: deciding that a session ended", () => {
  it.each(["completed", "failed"] as const)("asks for removal when the session is %s", async (status) => {
    const session = executingSession();
    transitionSessionStatus(session.id, status);
    const { client, removeTemp } = fake();
    await cleanUpTempFolders(client, listing([of(session.id)]));
    expect(removeTemp).toHaveBeenCalledWith("rt-a", PROJECT);
  });

  it.each(["refining", "approved", "executing"])("keeps the folder of a session that is %s", async (status) => {
    const session = executingSession();
    getDb().prepare("UPDATE records SET json = json_set(json, '$.status', ?) WHERE type = 'session' AND id = ?").run(status, session.id);
    const { client, removeTemp } = fake();
    await passes(client, listing([of(session.id)]));
    expect(removeTemp).not.toHaveBeenCalled();
  });

  it("keeps the folder when the ended session belongs to another project", async () => {
    const session = executingSession();
    transitionSessionStatus(session.id, "completed");
    const { client, removeTemp } = fake();
    await passes(client, listing([of(session.id, "p-other")]));
    expect(removeTemp).not.toHaveBeenCalled();
  });

  it.each(["starting", "running", "idle", "paused"])("asks nothing for a conversation the host reports as %s", async (state) => {
    const session = executingSession();
    transitionSessionStatus(session.id, "completed");
    const { client, removeTemp } = fake();
    await cleanUpTempFolders(client, listing([of(session.id)], state));
    expect(removeTemp).not.toHaveBeenCalled();
  });

  it("keeps the folder of a session that has no row, however long, and logs it once", async () => {
    const { client, removeTemp } = fake();
    await passes(client, listing([of("s-gone")]));
    expect(removeTemp).not.toHaveBeenCalled();
    expect(kept()).toEqual([["warn", "temp folder kept", { runtimeSessionId: "rt-a", projectId: PROJECT, sessionId: "s-gone", reason: "no session row" }]]);
  });

  it("keeps the folder of a session whose row cannot be read, and logs it", async () => {
    const session = executingSession();
    transitionSessionStatus(session.id, "completed");
    const { client, removeTemp } = fake();
    getDb().exec("ALTER TABLE records RENAME TO records_away");
    try {
      await passes(client, listing([of(session.id)]));
    } finally {
      getDb().exec("ALTER TABLE records_away RENAME TO records");
    }
    expect(removeTemp).not.toHaveBeenCalled();
    expect(kept().length).toBeGreaterThan(0);
  });

  it("goes on after a refused removal and never fails the pass", async () => {
    const session = executingSession();
    transitionSessionStatus(session.id, "completed");
    const { client, removeTemp } = fake();
    removeTemp.mockRejectedValueOnce(new Error("refused"));
    await expect(cleanUpTempFolders(client, listing([of(session.id, PROJECT, "rt-a"), of(session.id, PROJECT, "rt-b")]))).resolves.toBeUndefined();
    expect(removeTemp).toHaveBeenCalledTimes(2);
    await expect(cleanUpTempFolders(client, { sessions: [], tempFolders: 5 as never })).resolves.toBeUndefined();
  });

  it("does nothing for a host that lists no folders", async () => {
    const { client, removeTemp } = fake();
    await cleanUpTempFolders(client, { sessions: [] });
    expect(removeTemp).not.toHaveBeenCalled();
  });
});

describe("reconcile", () => {
  it("keeps the folder of a conversation whose session has no row", async () => {
    const { host, path } = await endedConversation({}, { appSessionId: "s-gone" });
    await reconcileHost({ client: host.client });
    expect(existsSync(path)).toBe(true);
    expect((await host.client.status()).tempFolders).toHaveLength(1);
  });

  it.each([
    ["the host is unreachable", new HostUnreachable("down")],
    ["reading the host fails in another way", new Error("broken")]
  ])("asks for no removal when %s", async (_name, error) => {
    const removeTemp = vi.fn();
    const client = { status: vi.fn(async () => Promise.reject(error)), removeTemp } as unknown as HostClient;
    await reconcileHost({ client }).catch(() => undefined);
    expect(removeTemp).not.toHaveBeenCalled();
  });

  it("removes nothing when the host cannot read its state file", async () => {
    const session = executingSession();
    const { host, root, path } = await endedConversation({}, { appSessionId: session.id });
    transitionSessionStatus(session.id, "completed");
    await host.close();
    writeFileSync(host.statePath, "{");
    const next = await startTestHost({ dir: host.dir, tempRoot: root });
    await reconcileHost({ client: next.client });
    expect((await next.client.status()).tempFolders).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  it("removes an ended session's folder, but not while the host drains", async () => {
    const session = executingSession();
    const { host, runtimeSessionId, path } = await endedConversation({}, { appSessionId: session.id });
    transitionSessionStatus(session.id, "completed");
    await host.client.request({ op: "drain" });
    const removeTemp = vi.spyOn(host.client, "removeTemp");
    const draining = await reconcileHost({ client: host.client });
    expect(draining).toMatchObject({ reachable: true, host: { draining: true } });
    // The pass awaits each removal request, so one it made is recorded by now: nothing to wait for.
    expect(removeTemp).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(true);
    await host.client.request({ op: "undrain" });
    await reconcileHost({ client: host.client });
    expect(removeTemp.mock.calls).toEqual([[runtimeSessionId, PROJECT]]);
    await forgotten(host);
    expect(existsSync(path)).toBe(false);
  });
});
