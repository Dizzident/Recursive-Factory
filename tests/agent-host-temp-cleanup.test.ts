// Removal of the conversations' temp folders: the host's refusals, the removal as the folder's user, and the app's
// decision that a session ended. Every root is inside a temp directory of the test; nothing is made under /run.
import { spawn } from "node:child_process";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
import { MISSING_SESSION_GRACE_MS, cleanUpTempFolders, resetTempCleanupForTests } from "@/lib/agent-host/temp-cleanup";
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

  it("refuses a record name that is not one it makes", async () => {
    const { root, record } = folder();
    const outside = join(root, "..", "victim");
    mkdirSync(outside);
    own(outside);
    await expect(removeTempFolder(root, uid, { ...record, name: "../victim" })).rejects.toThrow("bad_name");
    expect(existsSync(outside)).toBe(true);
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

const T0 = Date.parse("2030-01-01T00:00:00Z");
const at = (ms: number) => new Date(T0 + ms);
const MINUTE = 60_000;

function fake() {
  const removeTemp = vi.fn(async (_runtimeSessionId: string, _projectId: string) => ({ started: 1 }));
  return { removeTemp, client: { removeTemp } as unknown as HostClient };
}

function listing(tempFolders: HostTempFolder[], state = "exited") {
  return { sessions: tempFolders.map((folder) => ({ runtimeSessionId: folder.runtimeSessionId, state }) as HostSessionInfo), tempFolders };
}

const of = (appSessionId: string, projectId = PROJECT, runtimeSessionId = "rt-a"): HostTempFolder => ({ runtimeSessionId, appSessionId, projectId });

/** Reads once a minute from `from` to `to` minutes, as reconcile passes do. */
async function passes(client: HostClient, status: ReturnType<typeof listing>, from: number, to: number) {
  for (let minute = from; minute <= to; minute += 1) await cleanUpTempFolders(client, status, at(minute * MINUTE));
}

describe("app: deciding that a session ended", () => {
  it.each(["completed", "failed"] as const)("asks for removal when the session is %s", async (status) => {
    const session = executingSession();
    transitionSessionStatus(session.id, status);
    const { client, removeTemp } = fake();
    await cleanUpTempFolders(client, listing([of(session.id)]), at(0));
    expect(removeTemp).toHaveBeenCalledWith("rt-a", PROJECT);
  });

  it.each(["refining", "approved", "executing"])("keeps the folder of a session that is %s", async (status) => {
    const session = executingSession();
    getDb().prepare("UPDATE records SET json = json_set(json, '$.status', ?) WHERE type = 'session' AND id = ?").run(status, session.id);
    const { client, removeTemp } = fake();
    await passes(client, listing([of(session.id)]), 0, 11);
    expect(removeTemp).not.toHaveBeenCalled();
  });

  it("keeps the folder when the ended session belongs to another project", async () => {
    const session = executingSession();
    transitionSessionStatus(session.id, "completed");
    const { client, removeTemp } = fake();
    await passes(client, listing([of(session.id, "p-other")]), 0, 11);
    expect(removeTemp).not.toHaveBeenCalled();
  });

  it.each(["starting", "running", "idle", "paused"])("asks nothing for a conversation the host reports as %s", async (state) => {
    const session = executingSession();
    transitionSessionStatus(session.id, "completed");
    const { client, removeTemp } = fake();
    await cleanUpTempFolders(client, listing([of(session.id)], state), at(0));
    expect(removeTemp).not.toHaveBeenCalled();
  });

  it("removes a missing session's folder only after 10 minutes of reads without a row", async () => {
    const { client, removeTemp } = fake();
    const status = listing([of("s-gone")]);
    await passes(client, status, 0, MISSING_SESSION_GRACE_MS / MINUTE - 1);
    expect(removeTemp).not.toHaveBeenCalled();
    await cleanUpTempFolders(client, status, at(MISSING_SESSION_GRACE_MS));
    expect(removeTemp).toHaveBeenCalledTimes(1);
  });

  it("starts the wait again after a break in the reads", async () => {
    const { client, removeTemp } = fake();
    const status = listing([of("s-gone")]);
    await cleanUpTempFolders(client, status, at(0));
    await cleanUpTempFolders(client, status, at(11 * MINUTE));
    expect(removeTemp).not.toHaveBeenCalled();
  });

  it("keeps the folder and starts the wait again when the session cannot be read", async () => {
    const { client, removeTemp } = fake();
    const status = listing([of("s-gone")]);
    await passes(client, status, 0, 5);
    getDb().exec("ALTER TABLE records RENAME TO records_away");
    try {
      await cleanUpTempFolders(client, status, at(6 * MINUTE));
    } finally {
      getDb().exec("ALTER TABLE records_away RENAME TO records");
    }
    expect(logged.map(([, message]) => message)).toContain("temp folder kept");
    await passes(client, status, 7, 16);
    expect(removeTemp).not.toHaveBeenCalled();
    await cleanUpTempFolders(client, status, at(17 * MINUTE));
    expect(removeTemp).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the session has a row again", (status: ReturnType<typeof listing>) => status, true],
    ["the conversation runs again", (status: ReturnType<typeof listing>) => listing(status.tempFolders, "running"), false],
    ["the folder leaves the list", () => listing([]), false]
  ])("starts the wait again when %s", async (_name, between, withRow) => {
    const session = executingSession();
    const row = getDb().prepare("SELECT * FROM records WHERE type = 'session' AND id = ?").get(session.id) as Record<string, string>;
    const gone = () => getDb().prepare("DELETE FROM records WHERE type = 'session' AND id = ?").run(session.id);
    const { client, removeTemp } = fake();
    const status = listing([of(session.id)]);
    gone();
    await passes(client, status, 0, 5);
    if (withRow) getDb().prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES (@type, @id, @json, @created_at, @updated_at)").run(row);
    await cleanUpTempFolders(client, between(status), at(6 * MINUTE));
    if (withRow) gone();
    await passes(client, status, 7, 16);
    expect(removeTemp).not.toHaveBeenCalled();
    await cleanUpTempFolders(client, status, at(17 * MINUTE));
    expect(removeTemp).toHaveBeenCalled();
  });

  it("goes on after a refused removal and never fails the pass", async () => {
    const session = executingSession();
    transitionSessionStatus(session.id, "completed");
    const { client, removeTemp } = fake();
    removeTemp.mockRejectedValueOnce(new Error("refused"));
    await expect(cleanUpTempFolders(client, listing([of(session.id, PROJECT, "rt-a"), of(session.id, PROJECT, "rt-b")]), at(0))).resolves.toBeUndefined();
    expect(removeTemp).toHaveBeenCalledTimes(2);
    await expect(cleanUpTempFolders(client, { sessions: [], tempFolders: 5 as never }, at(0))).resolves.toBeUndefined();
  });

  it("does nothing for a host that lists no folders", async () => {
    const { client, removeTemp } = fake();
    await cleanUpTempFolders(client, { sessions: [] }, at(0));
    expect(removeTemp).not.toHaveBeenCalled();
  });
});

describe("reconcile", () => {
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
    const { host, path } = await endedConversation({}, { appSessionId: session.id });
    transitionSessionStatus(session.id, "completed");
    await host.client.request({ op: "drain" });
    await reconcileHost({ client: host.client });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(path)).toBe(true);
    await host.client.request({ op: "undrain" });
    await reconcileHost({ client: host.client });
    await forgotten(host);
    expect(existsSync(path)).toBe(false);
  });
});
