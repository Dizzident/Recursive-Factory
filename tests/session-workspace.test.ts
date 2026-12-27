import { startTestHost } from "./agent-host-harness";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { inspectCheckout } from "@/lib/autonomy/finished-work";
import { recoverInterruptedSessions, RESTART_MESSAGE } from "@/lib/autonomy/recovery";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { buildExecutionPrompt, initialExecutionPrompt } from "@/lib/claude/session-plan";
import { sessionWorktreePath } from "@/lib/git-worktrees";
import {
  connectGithubForUserOrg,
  createSession,
  getParentRepositoryByProjectId,
  getSessionById,
  getSystemSettings,
  patchSession,
  pushSessionWork,
  recordAgentTurn,
  setSessionPlan,
  transitionSessionStatus,
  updateSessionClaudeRuntime
} from "@/lib/mock-db";
import { recordPublishCheck } from "@/lib/must-ask/publish";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import {
  cleanupSessionWorktree,
  prepareSessionWorkspace,
  sessionWorkingDirectory,
  sharedCheckoutInUse,
  sharedCheckoutPath,
  sweepFinishedWorktrees,
  usesSharedCheckout
} from "@/lib/session-workspace";
import { PROJECT, clearBusyProject, fakeRunner } from "./autonomy-helpers";

const hostClients = new Map<unknown, import("@/lib/agent-host/client").HostClient>();
/** An in-process agent host whose Claude processes are made by `spawn` (the fake child); one host per spawn function. */
async function hostFor(spawn: unknown) {
  const known = hostClients.get(spawn);
  if (known) {
    return known;
  }
  const started = await startTestHost({ spawnImpl: spawn as never });
  hostClients.set(spawn, started.client);
  return started.client;
}

const authOk = async () => ({ mode: "api_key" as const, env: {} as NodeJS.ProcessEnv, info: { mode: "api_key" as const } });
const later = new Date(Date.now() + 10 * 60_000);

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => boolean; killed: boolean };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit("exit", 0, null);
    return true;
  };
  return child;
}

function newSession(prompt = "Add a toggle") {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: prompt });
  setSessionPlan(session.id, "Steps:\n1. Add it");
  // The app's check before a push (lib/must-ask/publish.ts): nothing in this work is published unasked.
  recordPublishCheck(session.id, { commit: "c".repeat(40), from: "b".repeat(40), effects: [] });
  return session;
}

beforeEach(() => {
  clearBusyProject();
});

describe("preparing a session's workspace", () => {
  it("creates the worktree once, records it on the session and shares one creation between concurrent callers", async () => {
    const session = newSession("Do it.\nCreate your branch `rf/my-feature` from the local branch `rf/some-base`.");
    const create = vi.fn(async (input: { sessionId: string; branchName?: string; baseBranch?: string; sourceCodeRoot: string; projectId: string }) => ({
      ok: true as const,
      path: sessionWorktreePath(input.sourceCodeRoot, input.projectId, input.sessionId),
      branch: input.branchName ?? "x",
      baseBranch: input.baseBranch ?? "main",
      created: true,
      fetched: false,
      dependencies: "skipped" as const
    }));
    const [a, b] = await Promise.all([
      prepareSessionWorkspace(session.id, { createWorktree: create as never }),
      prepareSessionWorkspace(session.id, { createWorktree: create as never })
    ]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    const expectedPath = sessionWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT, session.id);
    expect(a).toMatchObject({ ok: true, cwd: expectedPath, worktree: true, branch: "rf/my-feature" });
    expect(getSessionById(session.id)).toMatchObject({ worktreePath: expectedPath, branchName: "rf/my-feature", baseBranch: "rf/some-base" });
    expect(sessionWorkingDirectory(getSessionById(session.id)!)).toBe(expectedPath);
  });

  it("keeps a session that already ran in the shared checkout there", async () => {
    const session = newSession();
    updateSessionClaudeRuntime({ sessionId: session.id, claudeSessionId: "claude-old" });
    const create = vi.fn();
    const result = await prepareSessionWorkspace(session.id, { createWorktree: create as never });
    expect(create).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, cwd: sharedCheckoutPath(PROJECT), worktree: false });
    expect(usesSharedCheckout(getSessionById(session.id)!)).toBe(true);
  });

  it("reports why no worktree could be made", async () => {
    const session = newSession();
    const result = await prepareSessionWorkspace(session.id, { createWorktree: async () => ({ ok: false, error: "git_failure", errorDescription: "disk full" }) });
    expect(result).toEqual({ ok: false, reason: "Could not prepare the session's own checkout: disk full" });
    expect(getSessionById(session.id)?.worktreePath).toBeUndefined();
  });

  it("names the worktree's branch in the prompt and keeps the old wording without one", () => {
    const withTree = buildExecutionPrompt({ id: "s-7", initialPrompt: "Do it", plan: "Steps:\n1. x", worktreePath: "/w/s-7", branchName: "rf/session-s-7", baseBranch: "main" });
    expect(withTree).toContain("git worktree of your own, already on branch rf/session-s-7 (created from main)");
    expect(withTree).toContain("never commit to the default branch");
    expect(withTree).toContain("Do not push");
    expect(buildExecutionPrompt({ id: "s-7", initialPrompt: "Do it", plan: "" })).toContain("Work on a new git branch (for example rf/session-s-7)");
    expect(initialExecutionPrompt({ id: "s-7", initialPrompt: "x", plan: "", claudeSessionId: "c", worktreePath: "/w" })).toBe("");
  });
});

describe("session commands run in the worktree", () => {
  it("starts the Claude process with the worktree as its working directory and names the branch", async () => {
    const session = newSession();
    const child = fakeChild();
    const spawn = vi.fn(() => child as never);
    const started = await startAgentInBackground({ sessionId: session.id }, { resolveAuth: authOk, client: await hostFor(spawn) });
    expect(started).toMatchObject({ ok: true });
    const options = (spawn.mock.calls[0] as unknown as [string, string[], { cwd: string }])[2];
    const expected = sessionWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT, session.id);
    expect(options.cwd).toBe(expected);
    expect(String(child.stdin.read())).toContain(`already on branch rf/session-${session.id}`);
  });

  it("refuses to start when the worktree cannot be made, instead of falling back to the shared checkout", async () => {
    const session = newSession();
    const spawn = vi.fn();
    const result = await startAgentInBackground(
      { sessionId: session.id },
      { resolveAuth: authOk, client: await hostFor(spawn), workspace: { createWorktree: async () => ({ ok: false, error: "git_failure", errorDescription: "no space" }) } }
    );
    expect(result).toMatchObject({ ok: false });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("inspects finished work in the session's own worktree", async () => {
    const session = newSession();
    const worktree = sessionWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT, session.id);
    patchSession(session.id, { worktreePath: worktree });
    const cwds: string[] = [];
    const { runner } = fakeRunner();
    await inspectCheckout(PROJECT, { runner: async (input) => (cwds.push(input.cwd), runner(input)), hasScript: () => true }, session.id);
    expect(cwds.length).toBeGreaterThan(0);
    expect(new Set(cwds)).toEqual(new Set([worktree]));
    cwds.length = 0;
    await inspectCheckout(PROJECT, { runner: async (input) => (cwds.push(input.cwd), runner(input)), hasScript: () => true });
    expect(new Set(cwds)).toEqual(new Set([sharedCheckoutPath(PROJECT)]));
  });

  it("only treats a live legacy session as using the shared checkout", async () => {
    const worktreeSession = newSession();
    const child = fakeChild();
    await startAgentInBackground({ sessionId: worktreeSession.id }, { resolveAuth: authOk, client: await hostFor(vi.fn(() => child as never)) });
    expect(sharedCheckoutInUse(PROJECT)).toBe(false);
    const legacy = newSession();
    updateSessionClaudeRuntime({ sessionId: legacy.id, claudeSessionId: "claude-old" });
    await startAgentInBackground({ sessionId: legacy.id, message: "go" }, { resolveAuth: authOk, client: await hostFor(vi.fn(() => fakeChild() as never)) });
    expect(sharedCheckoutInUse(PROJECT)).toBe(true);
  });
});

describe("pushing from the session's checkout", () => {
  const push = () => vi.fn((_input: Record<string, unknown>) => ({ ok: true as const, value: { pushed: true as const, branch: "rf/x", commits: 1 } }));

  function connected() {
    const parent = getParentRepositoryByProjectId(PROJECT)!;
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: parent.githubOrg, accessToken: "token-admin" });
  }

  it("pushes from the worktree while it exists", async () => {
    connected();
    const session = newSession();
    const made = await prepareSessionWorkspace(session.id);
    if (!made.ok) throw new Error(made.reason);
    const stub = push();
    pushSessionWork(session.id, "u-admin", stub as never);
    expect(stub.mock.calls[0][0]).toMatchObject({ parentRepositoryPath: made.cwd, branch: undefined });
  });

  it("pushes the session's branch by name from the shared checkout once the worktree is gone", () => {
    connected();
    const session = newSession();
    patchSession(session.id, { worktreePath: join(getSystemSettings().sourceCodeRoot, PROJECT, "worktrees", "gone"), branchName: "rf/my-branch" });
    const stub = push();
    pushSessionWork(session.id, "u-admin", stub as never);
    expect(stub.mock.calls[0][0]).toMatchObject({ parentRepositoryPath: sharedCheckoutPath(PROJECT), branch: "rf/my-branch" });
  });

  it("keeps the old behaviour for a legacy session", () => {
    connected();
    const session = newSession();
    const stub = push();
    pushSessionWork(session.id, "u-admin", stub as never);
    expect(stub.mock.calls[0][0]).toMatchObject({ parentRepositoryPath: sharedCheckoutPath(PROJECT), branch: undefined });
  });
});

// Real git: a shared checkout at the app's source-code root, as the project user.
describe.skipIf(process.getuid?.() === 0)("worktree lifecycle of sessions with real git", () => {
  const defaultBranch = () => getParentRepositoryByProjectId(PROJECT)!.defaultBranch;
  const real = { mode: "real" as const, skipInstall: true };

  function setupSharedRepo() {
    const shared = sharedCheckoutPath(PROJECT);
    rmSync(join(shared, ".."), { recursive: true, force: true });
    mkdirSync(shared, { recursive: true });
    writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", "-b", defaultBranch(), shared]);
    writeFileSync(join(shared, "a.txt"), "one\n");
    git(shared, "add", "-A");
    git(shared, "commit", "-q", "-m", "base");
    git(shared, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
    return { shared, git };
  }

  it("resumes an interrupted session in its own worktree, recreating it from its branch when it is missing", async () => {
    const { shared, git } = setupSharedRepo();
    const session = newSession();
    const made = await prepareSessionWorkspace(session.id, real);
    if (!made.ok) throw new Error(made.reason);
    writeFileSync(join(made.cwd, "work.txt"), "committed\n");
    git(made.cwd, "add", "-A");
    git(made.cwd, "commit", "-q", "-m", "work");
    writeFileSync(join(made.cwd, "wip.txt"), "uncommitted\n");
    transitionSessionStatus(session.id, "executing");
    updateSessionClaudeRuntime({ sessionId: session.id, claudeSessionId: "claude-1" });
    recordAgentTurn(session.id, { state: "working" });

    // The worktree vanished (a rescue removal); recovery recreates it from the session branch, not the rescue branch.
    const { removeSessionWorktree } = await import("@/lib/git-worktrees");
    removeSessionWorktree({ projectId: PROJECT, sessionId: session.id, sourceCodeRoot: getSystemSettings().sourceCodeRoot, mode: "real" });
    expect(existsSync(made.cwd)).toBe(false);

    const spawn = vi.fn(() => fakeChild() as never);
    const results = await recoverInterruptedSessions({
      now: later,
      start: async (input) => startAgentInBackground(input, { resolveAuth: authOk, client: await hostFor(spawn), workspace: real })
    });
    expect(results).toContainEqual({ sessionId: session.id, outcome: "resumed" });
    const options = (spawn.mock.calls[0] as unknown as [string, string[], { cwd: string }])[2];
    expect(options.cwd).toBe(made.cwd);
    expect(readFileSync(join(made.cwd, "work.txt"), "utf8")).toBe("committed\n");
    expect(existsSync(join(made.cwd, "wip.txt"))).toBe(false);
    const rescue = git(shared, "branch", "--list", `rf/rescued-session-${session.id}-*`, "--format=%(refname:short)");
    expect(git(shared, "show", `${rescue}:wip.txt`)).toBe("uncommitted");
    expect(git(shared, "rev-parse", "--abbrev-ref", "HEAD")).toBe(defaultBranch());
    expect(RESTART_MESSAGE).toContain("git status");
  });

  it("removes the worktree of an accepted session once its branch is pushed, but not before", async () => {
    setupSharedRepo();
    const session = newSession();
    const made = await prepareSessionWorkspace(session.id, real);
    if (!made.ok) throw new Error(made.reason);
    transitionSessionStatus(session.id, "completed");
    // No push recorded yet: the worktree stays.
    expect(cleanupSessionWorktree(session.id, { mode: "real" })).toBe("kept_unpublished");
    expect(existsSync(made.cwd)).toBe(true);
    // A push that was skipped for lack of a GitHub connection also keeps it, so the push can be retried.
    patchSession(session.id, { branchPush: { status: "skipped", reason: "no_github_connection", message: "x", at: "now" } });
    expect(cleanupSessionWorktree(session.id, { mode: "real" })).toBe("kept_unpublished");
    patchSession(session.id, { branchPush: { status: "pushed", branch: made.branch, commits: 1, message: "ok", at: "now" } });
    expect(sweepFinishedWorktrees({ mode: "real" })).toEqual([session.id]);
    expect(existsSync(made.cwd)).toBe(false);
    // The record keeps the path: a later push goes through the branch name from the shared checkout.
    expect(getSessionById(session.id)?.worktreePath).toBe(made.cwd);
  });

  it("removes a failed session's worktree after rescuing what was not committed", async () => {
    const { shared, git } = setupSharedRepo();
    const session = newSession();
    const made = await prepareSessionWorkspace(session.id, real);
    if (!made.ok) throw new Error(made.reason);
    writeFileSync(join(made.cwd, "half.txt"), "half done\n");
    transitionSessionStatus(session.id, "failed");
    expect(cleanupSessionWorktree(session.id, { mode: "real" })).toBe("removed");
    expect(existsSync(made.cwd)).toBe(false);
    const rescue = git(shared, "branch", "--list", `rf/rescued-session-${session.id}-*`, "--format=%(refname:short)");
    expect(git(shared, "show", `${rescue}:half.txt`)).toBe("half done");
  });
});
