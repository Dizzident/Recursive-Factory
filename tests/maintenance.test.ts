import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navigation = vi.hoisted(() => ({ cookies: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (navigation.cookies.has(name) ? { name, value: navigation.cookies.get(name)! } : undefined),
    set: (name: string, value: string) => navigation.cookies.set(name, value),
    delete: (name: string) => navigation.cookies.delete(name)
  }),
  headers: async () => new Headers()
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { dismissAttentionAction } from "@/app/(workspace)/playbooks/actions";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { upsertRuntimeSessionByComposite, updateRuntimeSession } from "@/lib/claude/runtime-session-repo";
import * as runtimeSessions from "@/lib/claude/runtime-session-service";
import { sessionWorktreePath } from "@/lib/git-worktrees";
import { checkDiskUsage, DISK_ALERT_TITLE } from "@/lib/maintenance/disk-alert";
import { runDiskMaintenance } from "@/lib/maintenance/disk-maintenance";
import { emptyTrash, NODE_MODULES_PER_RUN, sweepNodeModules, TRASH_PER_PROJECT } from "@/lib/maintenance/node-modules-sweep";
import {
  createSession,
  getAttentionItem,
  getSessionById,
  getSystemSettings,
  listAttentionItems,
  listAttentionItemsForUser,
  patchSession,
  resolveAttentionItem,
  transitionSessionStatus
} from "@/lib/mock-db";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { prepareSessionWorkspace, PREPARATION_GRACE_MS, resetWorkspacePreparationsForTests, workspaceRecentlyPrepared } from "@/lib/session-workspace";
import { makeFactoryProject } from "./playbooks-helpers";
import { makePassableTempDir } from "./temp";

const PROJECT = "p-recursive-core";
const DAY = 24 * 60 * 60_000;
/** The sweep's clock: two days on, so sessions and folders made now are old enough. */
const later = () => Date.now() + 2 * DAY;
const sweep = (deps: Parameters<typeof sweepNodeModules>[0] = {}) => sweepNodeModules({ mode: "real", now: later(), ...deps });

let codeRoot: string;

beforeEach(() => {
  resetWorkspacePreparationsForTests();
  codeRoot = makePassableTempDir("rf-code-");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
  expect(getSystemSettings().sourceCodeRoot).toBe(codeRoot);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** As root the code under test works as the project's user, which must own what it works on. */
function handOver() {
  if (process.getuid?.() !== 0) return;
  const owner = ensureProjectUnixIdentity(PROJECT);
  execFileSync("chown", ["-R", "-h", `${owner.uid}:${owner.gid}`, join(codeRoot, PROJECT)]);
}

/** A finished session with a worktree that has a `.git` file, a lockfile and an installed, untracked node_modules. */
function finished(options: { status?: "completed" | "failed" | "executing"; tracked?: boolean; userId?: string } = {}) {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Work" });
  const worktree = sessionWorktreePath(codeRoot, PROJECT, session.id);
  const repo = join(codeRoot, PROJECT, "repo");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "safe.directory=*", ...args], { cwd });
  if (!existsSync(repo)) {
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    writeFileSync(join(repo, "package-lock.json"), "{}");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
  }
  git(repo, "worktree", "add", "-q", "-b", `rf/session-${session.id}`, worktree);
  mkdirSync(join(worktree, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(worktree, "node_modules", "dep", "index.js"), "");
  writeFileSync(join(worktree, "unpublished.txt"), "work");
  if (options.tracked) {
    git(worktree, "add", "-f", "node_modules/dep/index.js");
    git(worktree, "commit", "-qm", "vendored");
  }
  patchSession(session.id, { worktreePath: worktree });
  transitionSessionStatus(session.id, "executing");
  if (options.status !== "executing") transitionSessionStatus(session.id, options.status ?? "completed");
  handOver();
  return { id: session.id, worktree, modules: join(worktree, "node_modules") };
}

const trashEntries = () => (existsSync(join(codeRoot, PROJECT, "trash")) ? readdirSync(join(codeRoot, PROJECT, "trash")) : []);

function runtime(sessionId: string, hostState: string) {
  upsertRuntimeSessionByComposite({ runtimeSessionId: `rt-${sessionId}`, userId: "u-admin", projectId: PROJECT, appSessionId: sessionId, tabId: "tab", cwd: "/", snapshotDir: "/", status: "detached", started: true });
  updateRuntimeSession(`rt-${sessionId}`, { hostOwned: true, hostState });
}

describe("node_modules sweep", () => {
  it("removes only node_modules from completed and failed sessions", async () => {
    const done = finished();
    const failed = finished({ status: "failed" });
    expect(await sweep()).toEqual(expect.arrayContaining([done.id, failed.id]));
    for (const { worktree, modules } of [done, failed]) {
      expect(existsSync(modules)).toBe(false);
      expect(existsSync(join(worktree, "unpublished.txt"))).toBe(true);
      expect(existsSync(join(worktree, "package-lock.json"))).toBe(true);
    }
    expect(trashEntries()).toEqual([]);
  });

  it("keeps it for a session that has not finished, or finished or installed within a day", async () => {
    const executing = finished({ status: "executing" });
    expect(await sweep()).toEqual([]);
    const done = finished();
    expect(await sweep({ now: Date.now() })).toEqual([]);
    const fresh = new Date(later());
    utimesSync(done.modules, fresh, fresh);
    expect(await sweep()).toEqual([]);
    expect(existsSync(executing.modules) && existsSync(done.modules)).toBe(true);
  });

  it.each(["running", "paused"])("keeps it while the host owns a %s conversation", async (state) => {
    const done = finished();
    runtime(done.id, state);
    expect(await sweep()).toEqual([]);
    expect(existsSync(done.modules)).toBe(true);
  });

  it("keeps it while a runtime is live, also one that appears after the checks began", async () => {
    const done = finished();
    const live = vi.spyOn(runtimeSessions, "hasLiveRuntimeForAppSession").mockReturnValue(true);
    try {
      expect(await sweep()).toEqual([]);
      // Not live at the look before git runs, live at the one just before the rename.
      live.mockReset().mockReturnValueOnce(false).mockReturnValue(true);
      expect(await sweep()).toEqual([]);
      expect(live).toHaveBeenCalledTimes(2);
    } finally {
      live.mockRestore();
    }
    expect(existsSync(done.modules)).toBe(true);
  });

  it("keeps it while the workspace is being prepared and for 30 minutes after", async () => {
    const done = finished();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const preparation = prepareSessionWorkspace(done.id, {
      createWorktree: async () => {
        await gate;
        return { ok: false, error: "git_failure", errorDescription: "stopped" };
      }
    });
    expect(workspaceRecentlyPrepared(done.id)).toBe(true);
    expect(await sweep()).toEqual([]);
    release();
    await preparation;
    expect(await sweep()).toEqual([]);
    expect(existsSync(done.modules)).toBe(true);
    expect(workspaceRecentlyPrepared(done.id, Date.now() + PREPARATION_GRACE_MS + 1000)).toBe(false);
  });

  it("keeps a tracked node_modules, and keeps on a git failure or timeout", async () => {
    const vendored = finished({ tracked: true });
    expect(await sweep()).toEqual([]);
    expect(existsSync(vendored.modules)).toBe(true);

    const broken = finished();
    writeFileSync(join(broken.worktree, ".git"), "gitdir: /nowhere\n");
    expect(await sweep()).toEqual([]);
    expect(existsSync(broken.modules)).toBe(true);

    // A repository that would hang git for ever: its index is a pipe nobody writes to.
    const slow = finished();
    const index = join(codeRoot, PROJECT, "repo", ".git", "worktrees", slow.id, "index");
    renameSync(index, `${index}.moved`);
    execFileSync("mkfifo", [index]);
    handOver();
    const started = Date.now();
    expect(await sweep({ gitTimeoutMs: 1000 })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(existsSync(slow.modules)).toBe(true);
  });

  it("keeps it without a lockfile or a .git file", async () => {
    const noLock = finished();
    renameSync(join(noLock.worktree, "package-lock.json"), join(noLock.worktree, "other.json"));
    const noGit = finished();
    renameSync(join(noGit.worktree, ".git"), join(noGit.worktree, "git-moved"));
    expect(await sweep()).toEqual([]);
    expect(existsSync(noLock.modules) && existsSync(noGit.modules)).toBe(true);
  });

  it("keeps it when the worktrees folder is a link", async () => {
    const done = finished();
    const worktrees = join(codeRoot, PROJECT, "worktrees");
    renameSync(worktrees, `${worktrees}-moved`);
    symlinkSync(`${worktrees}-moved`, worktrees);
    handOver();
    expect(await sweep()).toEqual([]);
    expect(existsSync(done.modules)).toBe(true);
  });

  it("stops looking at a project for the run when git does not finish there", async () => {
    const stuck = finished();
    const index = join(codeRoot, PROJECT, "repo", ".git", "worktrees", stuck.id, "index");
    renameSync(index, `${index}.moved`);
    execFileSync("mkfifo", [index]);
    const next = finished();
    expect(await sweep({ gitTimeoutMs: 1000 })).toEqual([]);
    expect(existsSync(next.modules)).toBe(true);
  });

  it(`deletes at most ${TRASH_PER_PROJECT} leftovers of a project in a run`, async () => {
    const trash = join(codeRoot, PROJECT, "trash");
    for (let i = 0; i <= TRASH_PER_PROJECT; i += 1) mkdirSync(join(trash, `rf-node_modules-s-${i}-0000000000000000`), { recursive: true });
    handOver();
    expect(await emptyTrash({ now: later() })).toBe(TRASH_PER_PROJECT);
    expect(trashEntries()).toHaveLength(1);
  });

  it("leaves a folder outside the worktree alone when node_modules links to it", async () => {
    const done = finished();
    const outside = join(codeRoot, PROJECT, "outside");
    renameSync(done.modules, outside);
    symlinkSync(outside, done.modules);
    handOver();
    expect(await sweep()).toEqual([]);
    expect(existsSync(join(outside, "dep", "index.js"))).toBe(true);
  });

  it("does not follow a link inside node_modules", async () => {
    const done = finished();
    const outside = join(codeRoot, PROJECT, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "");
    symlinkSync(outside, join(done.modules, "linked"));
    handOver();
    expect(await sweep()).toEqual([done.id]);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  it("refuses a linked worktree and a linked trash", async () => {
    const linked = finished();
    const moved = join(codeRoot, PROJECT, "moved");
    renameSync(linked.worktree, moved);
    symlinkSync(moved, linked.worktree);
    handOver();
    expect(await sweep()).toEqual([]);
    expect(existsSync(join(moved, "node_modules"))).toBe(true);

    const done = finished();
    const elsewhere = join(codeRoot, PROJECT, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(codeRoot, PROJECT, "trash"));
    handOver();
    expect(await sweep()).toEqual([]);
    expect(existsSync(done.modules)).toBe(true);
  });

  it("leaves node_modules absent when a deletion is interrupted, and deletes the trash next run", async () => {
    const done = finished();
    const interrupted = vi.fn(async () => {
      throw new Error("killed");
    });
    expect(await sweep({ remove: interrupted })).toEqual([]);
    expect(existsSync(done.modules)).toBe(false);
    expect(trashEntries()).toHaveLength(1);

    mkdirSync(join(codeRoot, PROJECT, "trash", "not-ours"));
    handOver();
    expect(await emptyTrash()).toBe(0);
    expect(await emptyTrash({ now: later() })).toBe(1);
    expect(trashEntries()).toEqual(["not-ours"]);
  });

  it(`moves at most ${NODE_MODULES_PER_RUN} folders in a run, one deletion at a time`, async () => {
    const all = Array.from({ length: NODE_MODULES_PER_RUN + 1 }, () => finished());
    let active = 0;
    let most = 0;
    const remove = vi.fn(async () => {
      most = Math.max(most, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    expect(await sweep({ remove })).toHaveLength(NODE_MODULES_PER_RUN);
    expect(all.filter((one) => existsSync(one.modules))).toHaveLength(1);
    expect(most).toBe(1);
  });

  it("does not run twice at once", async () => {
    const [first, second] = await Promise.all([runDiskMaintenance({ usage: () => 0 }), runDiskMaintenance({ usage: () => 0 })]);
    expect([first, second]).toEqual([true, false]);
  });

  it("checks the disk while a cleanup is still running", async () => {
    expect(makeFactoryProject().id).toBe(TEMPLATE_PROJECT_ID);
    const first = runDiskMaintenance({ usage: () => 0 });
    expect(await runDiskMaintenance({ usage: () => 90 })).toBe(false);
    await first;
    expect(listAttentionItems({ projectIds: [TEMPLATE_PROJECT_ID] }).map((item) => item.title)).toContain(DISK_ALERT_TITLE);
  });
});

describe("disk alert", () => {
  // The alert goes to the project that holds the playbook templates, the first one named "Recursive Factory".
  beforeEach(() => {
    expect(makeFactoryProject().id).toBe(TEMPLATE_PROJECT_ID);
  });
  const full = (percent: number) => ({ usage: () => percent });
  const items = () => listAttentionItems({ projectIds: [TEMPLATE_PROJECT_ID] }).filter((item) => item.title === DISK_ALERT_TITLE);

  it("raises a warning from 85% and critical from 95%, naming volumes and no paths", () => {
    expect(checkDiskUsage(full(84.9))).toBe("quiet");
    expect(items()).toEqual([]);
    expect(checkDiskUsage(full(85))).toBe("raised");
    expect(items()).toMatchObject([{ severity: "warning", detail: "data: 85% used, code: 85% used, logs: 85% used" }]);
    expect(items()[0].detail).not.toContain("/");
    expect(checkDiskUsage(full(96))).toBe("raised");
    expect(items()).toMatchObject([{ severity: "critical" }]);
    expect(items()).toHaveLength(1);
  });

  it("keeps one open item across 85, 95 and 96 percent, updating its severity and detail", () => {
    let firstId: string | undefined;
    for (const [percent, severity] of [[85, "warning"], [95, "critical"], [96, "critical"]] as const) {
      expect(checkDiskUsage(full(percent))).toBe("raised");
      const open = items();
      expect(open).toHaveLength(1);
      firstId ??= open[0].id;
      expect(open[0]).toMatchObject({
        id: firstId,
        status: "open",
        severity,
        detail: `data: ${percent}% used, code: ${percent}% used, logs: ${percent}% used`
      });
    }
  });

  it("does not repeat an unchanged alert, or raise again within a day of a person resolving it", () => {
    checkDiskUsage(full(90));
    expect(checkDiskUsage(full(90))).toBe("quiet");
    resolveAttentionItem(items()[0].id, "dismissed", "u-admin");
    expect(checkDiskUsage(full(99))).toBe("quiet");
    expect(checkDiskUsage({ ...full(99), now: Date.now() + DAY + 1000 })).toBe("raised");
  });

  it("is not visible to or dismissable by someone who is neither a member of the project nor an administrator", async () => {
    checkDiskUsage(full(90));
    const [item] = items();
    const user = (await loginWithInternalOAuth("dev", "dev"))!;
    expect(listAttentionItemsForUser(user.id).map((one) => one.id)).not.toContain(item.id);
    const form = new FormData();
    form.set("itemId", item.id);
    await dismissAttentionAction(form).catch((error) => {
      if (!controlFlowOutcome(error)) throw error;
    });
    expect(getAttentionItem(item.id)?.status).toBe("open");
  });
});
