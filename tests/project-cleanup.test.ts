/** What deleting a project removes from the server, what it keeps, when it waits, and what it refuses. */
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { enqueueBackgroundJob, waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { resolveRuntimeSessionSnapshotDir } from "@/lib/claude/runtime-session-log";
import { listRuntimeSessionsForProject, upsertRuntimeSessionByComposite } from "@/lib/claude/runtime-session-repo";
import { getDb } from "@/lib/db/connection";
import {
  createPlaybookRun,
  createProject,
  createSession,
  deleteProjectWithOptions,
  getProjectById,
  getProjectCleanup,
  getSystemSettings,
  connectGithubForUserOrg,
  saveProjectCleanup
} from "@/lib/mock-db";
import { queuePlanJob } from "@/lib/plan-job";
import { enqueueOwnerRun } from "@/lib/playbooks/owner-run";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import { planProjectCleanup, runPendingProjectCleanups, runProjectCleanup, setProjectCleanupDepsForTests } from "@/lib/project-cleanup";
import type { ProjectCleanupDeps } from "@/lib/project-cleanup";
import { ensureProjectUnixIdentity, FolderHandOverRefused, removeProjectFolder } from "@/lib/project-user-runtime";
import { makePlaybook } from "./playbooks-helpers";
import { makePassableTempDir, makeTempDir } from "./temp";

// Lets a test make the clone of an import fail after it has made the project's user, home and code folder.
const clone = vi.hoisted(() => ({ fails: false }));
vi.mock("@/lib/git-runtime", async (original) => {
  const actual = await original<typeof import("@/lib/git-runtime")>();
  return {
    ...actual,
    cloneOrUpdateParentRepository: (input: Parameters<typeof actual.cloneOrUpdateParentRepository>[0]) => {
      const made = actual.cloneOrUpdateParentRepository(input);
      return clone.fails ? { ok: false as const, error: "git_failure" as const, errorDescription: "clone failed" } : made;
    }
  };
});

// The plan job itself is not under test here; it must only be a job of the project.
vi.mock("@/lib/plan-checkout", () => ({ preparePlanCheckout: vi.fn(() => ({ ok: false, reason: "none" })) }));

/** The host's users and groups, faked: what getent knows and what userdel and groupdel were asked to do. */
function fakeHost() {
  const users = new Map<string, number>();
  const groups = new Map<string, number>();
  const calls: string[] = [];
  let userdelStatus = 0;
  const deps: ProjectCleanupDeps = {
    // Files are still handled as the test's own user: only the user and group commands are faked.
    isRoot: true,
    run: (command, args) => {
      if (command === "getent") {
        const [database, name] = args as [string, string];
        const id = (database === "passwd" ? users : groups).get(name);
        return id === undefined ? { status: 2, stdout: "" } : { status: 0, stdout: database === "passwd" ? `${name}:x:${id}:${id}::/h:/bin/sh\n` : `${name}:x:${id}:\n` };
      }
      calls.push(`${command} ${args.join(" ")}`);
      if (command === "userdel" && userdelStatus) return { status: userdelStatus, stdout: "" };
      (command === "userdel" ? users : groups).delete(args[0]!);
      return { status: 0, stdout: "" };
    }
  };
  setProjectCleanupDepsForTests(deps);
  return { users, groups, calls, failUserdel: (status: number) => (userdelStatus = status) };
}

let host: ReturnType<typeof fakeHost>;

beforeEach(() => {
  host = fakeHost();
  vi.stubEnv("RF_SOURCE_CODE_ROOT", makePassableTempDir("rf-clean-code-"));
  vi.stubEnv("RF_USER_HOME_ROOT", makePassableTempDir("rf-clean-homes-"));
  vi.stubEnv("RF_RUNTIME_DATA_ROOT", makeTempDir("rf-clean-data-"));
  expect(getSystemSettings().sourceCodeRoot).toBe(process.env.RF_SOURCE_CODE_ROOT);
});

afterEach(async () => {
  await waitForBackgroundJobsForTests();
  setProjectCleanupDepsForTests(undefined);
  vi.unstubAllEnvs();
});

/** A project with a home (and login file), a code folder, one conversation row with its log, and its user. */
function seed(name = "Doomed") {
  const project = createProject({ name, description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" });
  const planned = planProjectCleanup(project.id, false);
  ensureProjectUnixIdentity(project.id);
  writeFileSync(join(planned.homePath, ".claude-login"), "login\n");
  mkdirSync(join(planned.codePath, "repo", "deep"), { recursive: true });
  writeFileSync(join(planned.codePath, "repo", "deep", "work.txt"), "unpushed\n");
  const snapshotDir = resolveRuntimeSessionSnapshotDir(getSystemSettings().runtimeDataRoot, `rt-${project.id}`);
  mkdirSync(snapshotDir, { recursive: true });
  writeFileSync(join(snapshotDir, "events.ndjson"), "{}\n");
  upsertRuntimeSessionByComposite({ runtimeSessionId: `rt-${project.id}`, userId: "u-admin", projectId: project.id, appSessionId: "s-gone", tabId: "t", status: "ended", started: true, cwd: planned.codePath, snapshotDir });
  host.users.set(planned.username, planned.uid);
  host.groups.set(planned.username, planned.gid);
  const remove = (deleteRepositories = false, actorUserId = "u-admin") =>
    deleteProjectWithOptions({ projectId: project.id, actorUserId, projectNameConfirmation: name, deleteRepositories, deleteRemoteRepository: async () => ({ ok: true }) });
  // Needed when the box is checked.
  connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory", accessToken: "gho_test" });
  return { id: project.id, ...planned, snapshotDir, remove };
}

const cleanupState = (result: Awaited<ReturnType<typeof deleteProjectWithOptions>>) => (result.ok ? result.value.cleanup : result.error);

describe("deleting a project", () => {
  it("removes the rows, logs, home, user and group, and keeps the code folder closed when the box is not checked", async () => {
    const doomed = seed();
    expect(cleanupState(await doomed.remove(false))).toBe("done");

    expect([doomed.homePath, doomed.snapshotDir].map((path) => existsSync(path))).toEqual([false, false]);
    expect(listRuntimeSessionsForProject(doomed.id)).toEqual([]);
    expect(host.calls).toEqual([`userdel ${doomed.username}`, `groupdel ${doomed.username}`]);
    expect(readFileSync(join(doomed.codePath, "repo", "deep", "work.txt"), "utf8")).toBe("unpushed\n");
    const kept = statSync(doomed.codePath);
    expect(kept.mode & 0o777).toBe(0o700);
    if (process.getuid?.() === 0) expect([kept.uid, kept.gid]).toEqual([0, 0]);
    expect(getProjectCleanup(doomed.id)).toMatchObject({ complete: true, sealed: true, removeCode: false });
  });

  it("removes the code folder too when the box is checked, and frees the id", async () => {
    const doomed = seed();
    expect(cleanupState(await doomed.remove(true))).toBe("done");
    expect([doomed.homePath, doomed.codePath].map((path) => existsSync(path))).toEqual([false, false]);
    expect(getProjectCleanup(doomed.id)).toBeUndefined();
    expect(createProject({ name: "Doomed", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" }).id).toBe(doomed.id);
  });

  it("never gives a kept folder's id, user or folder to a new project, and does not make its user again", async () => {
    const doomed = seed();
    await doomed.remove(false);
    const next = createProject({ name: "Doomed", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" });
    expect(next.id).toBe(`${doomed.id}-1`);
    expect(() => ensureProjectUnixIdentity(doomed.id)).toThrow("was deleted");
    expect(statSync(doomed.codePath).mode & 0o777).toBe(0o700);
  });

  it("keeps what is left after a failed step and finishes it on the next run, which may run twice", async () => {
    const doomed = seed();
    host.failUserdel(8);
    expect(cleanupState(await doomed.remove(true))).toBe("pending");
    expect(getProjectCleanup(doomed.id)).toMatchObject({ done: ["conversations", "logs", "home", "code"] });
    // The id stays reserved while the cleanup is pending.
    expect(createProject({ name: "Doomed", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" }).id).toBe(`${doomed.id}-1`);
    expect(await runPendingProjectCleanups()).toEqual({ done: 0, pending: 1 });
    host.failUserdel(0);
    expect(await runPendingProjectCleanups()).toEqual({ done: 1, pending: 0 });
    expect(getProjectCleanup(doomed.id)).toBeUndefined();
    expect(await runProjectCleanup(doomed.id)).toBe("done");
    expect(await runPendingProjectCleanups()).toEqual({ done: 0, pending: 0 });
  });

  it("finishes a run that is repeated after every step was already done", async () => {
    const doomed = seed();
    await doomed.remove(false);
    saveProjectCleanup({ ...getProjectCleanup(doomed.id)!, done: [], complete: false });
    expect(await runProjectCleanup(doomed.id)).toBe("done");
    expect(statSync(doomed.codePath).mode & 0o777).toBe(0o700);
    expect(host.calls).toEqual([`userdel ${doomed.username}`, `groupdel ${doomed.username}`]);
  });

  it.each([
    ["uid", (doomed: ReturnType<typeof seed>) => host.users.set(doomed.username, doomed.uid + 1)],
    ["gid", (doomed: ReturnType<typeof seed>) => host.groups.set(doomed.username, doomed.gid + 1)]
  ])("refuses to remove a user or group whose %s is not the recorded one", async (_what, change) => {
    const doomed = seed();
    change(doomed);
    expect(cleanupState(await doomed.remove(false))).toBe("pending");
    expect(host.calls.filter((call) => call.startsWith("groupdel"))).toEqual([]);
    expect(host.groups.has(doomed.username)).toBe(true);
  });

  it("removes links as links: the files they point to survive", async () => {
    const doomed = seed();
    const outside = makeTempDir("rf-clean-outside-");
    writeFileSync(join(outside, "keep.txt"), "mine\n");
    symlinkSync(outside, join(doomed.homePath, "inside-link"));
    symlinkSync(join(outside, "keep.txt"), join(doomed.codePath, "repo", "deep", "file-link"));
    renameSync(doomed.homePath, `${doomed.homePath}-real`);
    symlinkSync(outside, doomed.homePath);
    expect(cleanupState(await doomed.remove(true))).toBe("done");
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("mine\n");
    expect(lstatSync(doomed.homePath, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(doomed.codePath)).toBe(false);
  });

  it.each(["RF_USER_HOME_ROOT", "RF_SOURCE_CODE_ROOT"])("refuses when %s is a link, leaving what it points to", async (name) => {
    const doomed = seed();
    const root = process.env[name]!;
    renameSync(root, `${root}-real`);
    symlinkSync(`${root}-real`, root);
    try {
      expect(cleanupState(await doomed.remove(true))).toBe("pending");
      const kept = name === "RF_USER_HOME_ROOT" ? join(`${root}-real`, doomed.username, ".claude-login") : join(`${root}-real`, doomed.id, "repo", "deep", "work.txt");
      expect(existsSync(kept)).toBe(true);
    } finally {
      unlinkSync(root);
      renameSync(`${root}-real`, root);
    }
    expect(await runProjectCleanup(doomed.id)).toBe("done");
  });

  it("refuses a record whose path is not where the configuration puts it", async () => {
    const doomed = seed();
    const elsewhere = makeTempDir("rf-clean-elsewhere-");
    host.failUserdel(8);
    await doomed.remove(true);
    saveProjectCleanup({ ...getProjectCleanup(doomed.id)!, done: [], codePath: elsewhere });
    expect(await runProjectCleanup(doomed.id)).toBe("pending");
    expect(existsSync(elsewhere)).toBe(true);
  });

  it.each([
    ["a manual plan", (projectId: string) => {
      const session = createSession({ projectId, userId: "u-admin", initialPrompt: "x" });
      queuePlanJob({ sessionId: session.id, requesterId: "u-admin", refinement: "", requestId: "r" });
    }],
    ["an owner run", (projectId: string) => {
      const playbook = makePlaybook({ name: "Owner", projectId });
      const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
      enqueueOwnerRun(run.id);
    }],
    ["a playbook run", (projectId: string) => {
      const playbook = makePlaybook({ name: "Watcher", projectId });
      expect(startPlaybookRun(playbook.id, { trigger: "manual" }).ok).toBe(true);
    }]
  ])("waits for %s of the project that is still queued", async (_what, start) => {
    const doomed = seed();
    // One slot per lane, held, so the project's job stays queued through the deletion.
    const free: Array<() => void> = [];
    const { setBackgroundJobCapsProvider } = await import("@/lib/claude/background-jobs");
    setBackgroundJobCapsProvider(() => ({ general: 1, plan: 1 }));
    for (const lane of ["general", "plan"] as const) enqueueBackgroundJob(`hold-${lane}`, () => new Promise<void>((resolve) => void free.push(resolve)), { projectId: "p-other", lane, priority: 200 });
    start(doomed.id);
    expect(cleanupState(await doomed.remove(true))).toBe("pending");
    expect([doomed.homePath, doomed.codePath].map((path) => existsSync(path))).toEqual([true, true]);
    expect(host.calls).toEqual([]);
    free.forEach((release) => release());
    await waitForBackgroundJobsForTests();
    expect(await runProjectCleanup(doomed.id)).toBe("done");
    expect(existsSync(doomed.codePath)).toBe(false);
  });

  it("stops a live conversation first and waits while the host cannot be reached", async () => {
    const { setHostClientForTests, HostUnreachable } = await import("@/lib/agent-host/client");
    const request = vi.fn().mockRejectedValue(new HostUnreachable("down"));
    setHostClientForTests({ request } as never);
    try {
      const doomed = seed();
      getDb().prepare("UPDATE claude_runtime_sessions SET host_owned = 1, host_state = 'running' WHERE project_id = ?").run(doomed.id);
      expect(cleanupState(await doomed.remove(true))).toBe("pending");
      expect(request).toHaveBeenCalledWith({ op: "stop", runtimeSessionId: `rt-${doomed.id}` });
      expect([doomed.homePath, doomed.codePath, doomed.snapshotDir].map((path) => existsSync(path))).toEqual([true, true, true]);
      request.mockResolvedValue({});
      expect(await runProjectCleanup(doomed.id)).toBe("done");
      expect(existsSync(doomed.homePath)).toBe(false);
    } finally {
      setHostClientForTests(undefined);
    }
  });

  it("starts nothing for a project deleted while the start was under way", async () => {
    const { ensureRuntimeSession } = await import("@/lib/claude/runtime-session-service");
    const { HostSessionLink } = await import("@/lib/agent-host/session-link");
    const { HostRequestError } = await import("@/lib/agent-host/client");
    const request = vi.fn(async () => ({}));
    const status = vi.fn().mockRejectedValue(new HostRequestError("not_found", "none"));
    const doomed = seed();
    // Deleted while the host is being asked what it can do: the last thing awaited before the start is requested.
    const hello = vi.fn(async () => {
      await doomed.remove(true);
      return { features: ["model"] };
    });
    const link = new HostSessionLink({ runtimeSessionId: "rt-late", appSessionId: "s-late", projectId: doomed.id, snapshotDir: doomed.snapshotDir, client: { request, status, hello } as never });

    await expect(link.attachOrStart({ appSessionId: "s-late", projectId: doomed.id, cwd: doomed.codePath, snapshotDir: doomed.snapshotDir, options: {} } as never)).rejects.toThrow("deleted");
    expect(request).not.toHaveBeenCalled();
    expect(() =>
      ensureRuntimeSession({ userId: "u-admin", projectId: doomed.id, appSessionId: "s-late", tabId: "t", storagePath: getSystemSettings().runtimeDataRoot, cwd: doomed.codePath, auth: { mode: "cli_login" } as never, createManager: () => ({}) as never })
    ).toThrow("deleted");
    expect(listRuntimeSessionsForProject(doomed.id)).toEqual([]);
    expect(existsSync(doomed.homePath)).toBe(false);
  });

  it("leaves a folder, unchanged, that holds a hard link to another owner's file, and says so", async () => {
    const root = makePassableTempDir("rf-clean-foreign-");
    const folder = join(root, "p-own");
    mkdirSync(folder);
    writeFileSync(join(folder, "plain.txt"), "plain\n");
    const outside = join(makeTempDir("rf-clean-outside-"), "secret.txt");
    writeFileSync(outside, "outside\n");
    linkSync(outside, join(folder, "linked.txt"));
    const before = statSync(outside);

    // The file's owner is not the project's user.
    await expect(removeProjectFolder({ uid: before.uid + 1, gid: before.gid + 1 }, root, folder)).rejects.toBeInstanceOf(FolderHandOverRefused);
    expect([join(folder, "linked.txt"), join(folder, "plain.txt")].map((path) => existsSync(path))).toEqual([true, true]);
    expect([statSync(outside).uid, statSync(outside).mode]).toEqual([before.uid, before.mode]);
  });

  it("reports a deletion as refused while a folder is left for that reason, and keeps the user", async () => {
    const { setHostClientForTests, HostUnreachable } = await import("@/lib/agent-host/client");
    const request = vi.fn().mockRejectedValue(new HostUnreachable("down"));
    setHostClientForTests({ request } as never);
    try {
      const doomed = seed();
      getDb().prepare("UPDATE claude_runtime_sessions SET host_owned = 1, host_state = 'running' WHERE project_id = ?").run(doomed.id);
      const outside = join(makeTempDir("rf-clean-outside-"), "secret.txt");
      writeFileSync(outside, "outside\n");
      linkSync(outside, join(doomed.codePath, "repo", "linked.txt"));
      expect(cleanupState(await doomed.remove(true))).toBe("pending");
      // As on a server, where the file's owner and the project's user differ.
      const record = getProjectCleanup(doomed.id)!;
      saveProjectCleanup({ ...record, uid: statSync(outside).uid + 1, gid: statSync(outside).gid + 1 });
      request.mockResolvedValue({});
      expect(await runProjectCleanup(doomed.id)).toBe("refused");
      expect(existsSync(join(doomed.codePath, "repo", "linked.txt"))).toBe(true);
      expect(getProjectCleanup(doomed.id)?.done).not.toContain("code");
      expect(host.users.has(doomed.username)).toBe(true);
    } finally {
      setHostClientForTests(undefined);
    }
  });

  it("removes a folder whose hard-linked files the project's user owns", async () => {
    const root = makePassableTempDir("rf-clean-own-");
    const folder = join(root, "p-own");
    mkdirSync(folder);
    writeFileSync(join(folder, "a"), "a\n");
    linkSync(join(folder, "a"), join(folder, "b"));
    const owner = statSync(join(folder, "a"));
    await removeProjectFolder({ uid: owner.uid, gid: owner.gid }, root, folder);
    expect(existsSync(folder)).toBe(false);
  });

  it("removes nothing when the hard-link check cannot run", async () => {
    const root = makePassableTempDir("rf-clean-nocheck-");
    const folder = join(root, "p-own");
    mkdirSync(folder);
    writeFileSync(join(folder, "a"), "a\n");
    vi.stubEnv("PATH", "");
    await expect(removeProjectFolder({ uid: 1, gid: 1 }, root, folder)).rejects.toThrow("could not be checked");
    expect(existsSync(join(folder, "a"))).toBe(true);
  });

  it("removes the home and user although a conversation's log folder cannot be removed", async () => {
    const doomed = seed();
    const elsewhere = makeTempDir("rf-clean-elsewhere-");
    getDb().prepare("UPDATE claude_runtime_sessions SET snapshot_dir = ? WHERE project_id = ?").run(elsewhere, doomed.id);
    expect(cleanupState(await doomed.remove(true))).toBe("pending");
    expect([doomed.homePath, doomed.codePath, elsewhere].map((path) => existsSync(path))).toEqual([false, false, true]);
    expect(host.users.has(doomed.username)).toBe(false);
    expect(getProjectCleanup(doomed.id)?.done).not.toContain("logs");
  });

  it.each([
    ["a user who is not a member", "u-nobody", "project_access_denied"],
    ["a plain user", "u-standard", "forbidden_role"]
  ])("refuses %s and removes nothing", async (_who, actor, error) => {
    const doomed = seed();
    getDb().prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('project_member', 'pm-x', ?, 'a', 'a')").run(JSON.stringify({ id: "pm-x", projectId: doomed.id, userId: "u-standard" }));
    expect(cleanupState(await doomed.remove(true, actor))).toBe(error);
    expect(getProjectById(doomed.id)).toBeDefined();
    expect(getProjectCleanup(doomed.id)).toBeUndefined();
    expect([doomed.homePath, doomed.codePath].map((path) => existsSync(path))).toEqual([true, true]);
  });
});

describe("rolling back a failed import", () => {
  async function failedImport(prepare: (id: string) => void) {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "acme", accessToken: "gho_test" });
    const id = "p-rolled";
    prepare(id);
    // tests/setup.ts has already loaded the data layer: load it again so the mocked clone is the one it calls.
    vi.resetModules();
    const { importProjectFromGithub } = await import("@/lib/mock-db");
    const result = await importProjectFromGithub({
      name: "Rolled",
      description: "d",
      repository: "acme/thing",
      createdByUserId: "u-admin",
      fetchRepository: async () => ({ ok: true, value: { id: "1", owner: "acme", name: "thing", githubUrl: "https://github.com/acme/thing", defaultBranch: "main", archived: false, canPush: true } }) as never
    });
    expect(result.ok).toBe(false);
    expect(getProjectById(id)).toBeUndefined();
    expect(getProjectCleanup(id)).toBeUndefined();
    return planProjectCleanup(id, true);
  }

  beforeEach(() => void (clone.fails = true));
  afterEach(() => void (clone.fails = false));

  it("keeps the copied connection when the one it was copied from was removed during the rollback", async () => {
    connectGithubForUserOrg({ userId: "u-power", githubOrg: "mine", accessToken: "gho_only" });
    vi.resetModules();
    const data = await import("@/lib/mock-db");
    const cleanup = await import("@/lib/project-cleanup");
    cleanup.setProjectCleanupDepsForTests({
      isRoot: true,
      // Stands for a disconnect of the original connection that lands before the rollback removes its copy.
      run: () => {
        data.deleteGithubConnection("u-power", "mine");
        return { status: 2, stdout: "" };
      }
    });
    const result = await data.importProjectFromGithub({
      name: "Rolled",
      description: "d",
      repository: "acme/thing",
      createdByUserId: "u-power",
      fetchRepository: async () => ({ ok: true, value: { id: "1", owner: "acme", name: "thing", githubUrl: "https://github.com/acme/thing", defaultBranch: "main", archived: false, canPush: true } }) as never
    });
    expect(result.ok).toBe(false);
    expect(data.listGithubConnectionsForUser("u-power").map((entry) => entry.githubOrg)).toEqual(["acme"]);
  });

  it("removes the home and code folder the attempt made", async () => {
    const left = await failedImport(() => undefined);
    expect([left.homePath, left.codePath].map((path) => existsSync(path))).toEqual([false, false]);
  });

  it("leaves a home and code folder that were there before", async () => {
    const left = await failedImport((id) => {
      const planned = planProjectCleanup(id, true);
      mkdirSync(planned.homePath, { recursive: true });
      writeFileSync(join(planned.homePath, "old.txt"), "old\n");
      mkdirSync(planned.codePath, { recursive: true });
      writeFileSync(join(planned.codePath, "old.txt"), "old\n");
    });
    expect([join(left.homePath, "old.txt"), join(left.codePath, "old.txt")].map((path) => existsSync(path))).toEqual([true, true]);
  });
});
