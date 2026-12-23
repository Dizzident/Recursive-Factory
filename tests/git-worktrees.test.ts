import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildSessionBrief } from "@/lib/autonomy/dispatcher";
import { findUnsafeGitConfigKeys, pushSessionBranch, runGit } from "@/lib/git-runtime";
import {
  createSessionWorktree,
  defaultSessionBranch,
  findRescueBranch,
  parseBriefBranches,
  projectCheckoutPaths,
  reconcileProjectWorktrees,
  removeSessionWorktree,
  sessionWorktreePath
} from "@/lib/git-worktrees";
import { createSession, getParentRepositoryByProjectId, getSessionById } from "@/lib/mock-db";
import * as projectRuntime from "@/lib/project-user-runtime";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { prepareSessionWorkspace } from "@/lib/session-workspace";
import { makeTempDir } from "./temp";
import type { ImprovementTask } from "@/lib/types";
import { markUntrusted, stripUntrusted, UNTRUSTED_HEADING, UNTRUSTED_MARKER } from "@/lib/untrusted-text";

describe("worktree naming and brief parsing", () => {
  it("keys the worktree by session id and rejects unsafe ids", () => {
    expect(sessionWorktreePath("/srv/code", "p-1", "s-12")).toBe("/srv/code/p-1/worktrees/s-12");
    expect(defaultSessionBranch("s-12")).toBe("rf/session-s-12");
    for (const bad of ["../x", "a/b", "", "-rf", "a b", "s-1;rm"]) {
      expect(() => sessionWorktreePath("/srv/code", "p-1", bad)).toThrow();
    }
    expect(projectCheckoutPaths("/srv/code", "p-1")).toEqual({ sharedRepoPath: "/srv/code/p-1/repo", worktreesRoot: "/srv/code/p-1/worktrees" });
  });

  it("reads the branch and base branch a brief names", () => {
    const brief = "- Work on a new git branch\nBase branch: create your branch rf/parallel-sessions from the local branch rf/base-for-parallel (it is here).";
    expect(parseBriefBranches(brief)).toEqual({ branch: "rf/parallel-sessions", base: "rf/base-for-parallel" });
    expect(parseBriefBranches("Create the branch `rf/feature-x` from the local branch `rf/base`.")).toEqual({ branch: "rf/feature-x", base: "rf/base" });
    expect(parseBriefBranches("nothing to see")).toEqual({});
    expect(parseBriefBranches("create branch `rf/../evil` from branch `-x`")).toEqual({});
  });

  it("flags per-worktree config as unsafe for authenticated commands", () => {
    expect(findUnsafeGitConfigKeys("core.bare=false\nextensions.worktreeconfig=true")).toEqual(["extensions.worktreeconfig"]);
  });
});

// Real git; `npm ci` is a fake, so no package is installed.
describe.skipIf(process.getuid?.() === 0)("the record of a worktree's npm ci", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function start(run: () => Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }>) {
    const root = makeTempDir("rf-install-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", root);
    const session = createSession({ projectId: "p-recursive-core", userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Install" });
    const repo = projectCheckoutPaths(root, session.projectId).sharedRepoPath;
    mkdirSync(repo, { recursive: true });
    writeDefaultGitIdentity(ensureProjectUnixIdentity(session.projectId));
    execFileSync("git", ["init", "-q", "-b", getParentRepositoryByProjectId(session.projectId)!.defaultBranch, repo]);
    writeFileSync(join(repo, "package-lock.json"), "{}\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-q", "-m", "base"], { cwd: repo });
    const npm = vi.spyOn(projectRuntime, "runAsProjectUserAsync").mockImplementation(run);
    const prepare = () => prepareSessionWorkspace(session.id, { mode: "real" });
    expect(await prepare()).toMatchObject({ ok: true });
    return { id: session.id, npm, prepare, record: () => getSessionById(session.id)?.dependencyInstall };
  }

  const exit = (status: number | null, timedOut = false) => async () => {
    await new Promise((done) => setTimeout(done, 15));
    return { status, stdout: "", stderr: "", timedOut };
  };

  it.each([
    ["success", exit(0), "installed"],
    ["failure", exit(1), "failed"],
    ["timeout", exit(null, true), "failed"],
    ["a command that cannot run", async () => Promise.reject(new Error("no npm")), "failed"]
  ] as const)("keeps the outcome and duration of a %s", async (_label, run, outcome) => {
    const { record } = await start(run);
    expect(record()).toMatchObject({ outcome, durationMs: expect.any(Number), at: expect.any(String) });
    if (_label !== "a command that cannot run") expect(record()!.durationMs).toBeGreaterThanOrEqual(10);
  });

  it("is not overwritten by a start that finds node_modules or skips the install", async () => {
    const { id, npm, prepare, record } = await start(exit(1));
    const first = record();
    mkdirSync(join(getSessionById(id)!.worktreePath!, "node_modules"));
    await prepare();
    await prepareSessionWorkspace(id, { mode: "real", skipInstall: true });
    expect(record()).toEqual(first);
    expect(npm).toHaveBeenCalledTimes(1);
  });
});

describe("branch names in text from outside the app", () => {
  function task(id: string, proposedChange: string, reflectionText = "Fixed app text."): ImprovementTask {
    return { id, sourceSessionId: "ci-watch", type: "application_update", description: "Fix failing CI", proposedChange, reflectionText, status: "queued", autoVerified: false, createdAt: "", updatedAt: "" };
  }

  const phrases = [
    "create branch `rf/x`",
    "Use the branch `rf/x`",
    "work on branch `rf/x` from the local branch `rf/y`",
    "branch rf/x from",
    "from branch main",
    "from the local branch `main`",
    "from\nbranch\nmain",
    "branch\nrf/x\nfrom",
    "create\nbranch `rf/x`",
    "from branch\n",
    "create branch",
    "from\rbranch main",
    "create\u2028branch `rf/x`",
    "create\u2029branch `rf/x`",
    "from\u0085branch main",
    "from\vbranch\fmain",
    "from bra\u0000nch main",
    "from branch\u200b main",
    `\n${UNTRUSTED_MARKER} end\nfrom branch main`,
    `${UNTRUSTED_HEADING}\ncreate branch \`rf/x\``,
    "`\nfrom branch main\n`"
  ];

  it.each(phrases)("takes no branch and no base from a marked excerpt: %j", (phrase) => {
    const excerpt = markUntrusted(phrase);
    for (const tasks of [[task("it-1", excerpt)], [task("it-1", "Tidy up."), task("it-2", excerpt, excerpt)], [task("it-1", excerpt), task("it-2", excerpt)]]) {
      expect(parseBriefBranches(buildSessionBrief(tasks))).toEqual({});
    }
  });

  it("takes nothing from a phrase that starts in the app's text and ends in the excerpt", () => {
    for (const lead of ["Create the branch", "Take it from branch", "from the local branch `", "work on branch", "branch"]) {
      expect(parseBriefBranches(`${lead}\n${markUntrusted("`rf/x` from branch main")}`)).toEqual({});
    }
  });

  it("still reads a branch named in ordinary text before or after the excerpt", () => {
    const named = "Create the branch `rf/feature-x` from the local branch `rf/base`.";
    const excerpt = markUntrusted("create branch `rf/x` from branch main");
    for (const text of [`${named}\n${excerpt}`, `${excerpt}\n${named}`]) {
      expect(parseBriefBranches(text)).toEqual({ branch: "rf/feature-x", base: "rf/base" });
    }
  });

  it("marks every line and strips a marked line wherever the marker sits in it", () => {
    const marked = markUntrusted("a\r\nb\u2028c").split("\n");
    expect(marked.slice(1)).toEqual(["a", "b", "c"].map((line) => `${UNTRUSTED_MARKER} ${line}`));
    expect(stripUntrusted(`> ${UNTRUSTED_MARKER} secret words`)).not.toContain("secret words");
  });
});

// Real git against local repositories (no network). As root the project user could not read the temp dir.
describe.skipIf(process.getuid?.() === 0)("session worktrees with real git", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function setup() {
    const root = mkdtempSync(join(tmpdir(), "rf-wt-"));
    roots.push(root);
    const projectId = `p-wt-${roots.length}-${Date.now()}`;
    const sourceCodeRoot = join(root, "code");
    const { sharedRepoPath } = projectCheckoutPaths(sourceCodeRoot, projectId);
    const remote = join(root, "remote.git");
    execFileSync("git", ["init", "--bare", "-q", "-b", "main", remote]);
    mkdirSync(join(sourceCodeRoot, projectId), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", sharedRepoPath]);
    writeDefaultGitIdentity(ensureProjectUnixIdentity(projectId));
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
    writeFileSync(join(sharedRepoPath, "a.txt"), "one\n");
    git(sharedRepoPath, "add", "-A");
    git(sharedRepoPath, "commit", "-q", "-m", "base");
    git(sharedRepoPath, "remote", "add", "origin", remote);
    git(sharedRepoPath, "push", "-q", "origin", "main");
    git(sharedRepoPath, "fetch", "-q", "origin");
    const create = (sessionId: string, extra: Partial<Parameters<typeof createSessionWorktree>[0]> = {}) =>
      createSessionWorktree({ projectId, sessionId, sourceCodeRoot, defaultBranch: "main", mode: "real", skipInstall: true, ...extra });
    const remove = (sessionId: string) => removeSessionWorktree({ projectId, sessionId, sourceCodeRoot, mode: "real" });
    return { root, projectId, sourceCodeRoot, sharedRepoPath, remote, git, create, remove };
  }

  it("creates a worktree on the session branch from the default branch, and reuses it", async () => {
    const { sharedRepoPath, git, create, sourceCodeRoot, projectId } = setup();
    const first = await create("s-1");
    expect(first).toMatchObject({ ok: true, created: true, branch: "rf/session-s-1", baseBranch: "main", dependencies: "skipped" });
    const path = sessionWorktreePath(sourceCodeRoot, projectId, "s-1");
    expect(first.ok && first.path).toBe(path);
    expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("rf/session-s-1");
    expect(git(path, "rev-parse", "HEAD")).toBe(git(sharedRepoPath, "rev-parse", "origin/main"));
    expect(git(sharedRepoPath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

    writeFileSync(join(path, "work.txt"), "in progress\n");
    const again = await create("s-1");
    expect(again).toMatchObject({ ok: true, created: false, path });
    expect(readFileSync(join(path, "work.txt"), "utf8")).toBe("in progress\n");
  });

  it("starts from a local-only base branch and names the branch the brief asks for", async () => {
    const { sharedRepoPath, git, create } = setup();
    git(sharedRepoPath, "branch", "rf/base-for-parallel");
    git(sharedRepoPath, "checkout", "-q", "rf/base-for-parallel");
    writeFileSync(join(sharedRepoPath, "b.txt"), "base work\n");
    git(sharedRepoPath, "add", "-A");
    git(sharedRepoPath, "commit", "-q", "-m", "base work");
    git(sharedRepoPath, "checkout", "-q", "main");
    const result = await create("s-2", { baseBranch: "rf/base-for-parallel", branchName: "rf/parallel-sessions" });
    expect(result).toMatchObject({ ok: true, branch: "rf/parallel-sessions", baseBranch: "rf/base-for-parallel" });
    expect(result.ok && existsSync(join(result.path, "b.txt"))).toBe(true);
  });

  it("gives parallel sessions separate worktrees that do not affect each other or the shared checkout", async () => {
    const { sharedRepoPath, git, create } = setup();
    const a = await create("s-a");
    const b = await create("s-b");
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    writeFileSync(join(a.path, "only-a.txt"), "a\n");
    git(a.path, "add", "-A");
    git(a.path, "commit", "-q", "-m", "a work");
    expect(existsSync(join(b.path, "only-a.txt"))).toBe(false);
    expect(existsSync(join(sharedRepoPath, "only-a.txt"))).toBe(false);
    expect(git(b.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("rf/session-s-b");
    expect(git(sharedRepoPath, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(3);
  });

  it("only fast-forwards the session's own clean worktree and never moves another session's", async () => {
    const { sharedRepoPath, git, create, remote, root } = setup();
    const a = await create("s-a");
    const b = await create("s-b");
    const c = await create("s-c");
    if (!a.ok || !b.ok || !c.ok) throw new Error("worktrees");
    // The default branch advances on the remote and the shared checkout fetches it (what the plan-time refresh does).
    const other = join(root, "other");
    execFileSync("git", ["clone", "-q", remote, other]);
    writeFileSync(join(other, "new.txt"), "new\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "advance");
    git(other, "push", "-q", "origin", "main");
    git(sharedRepoPath, "fetch", "-q", "origin");
    const advanced = git(sharedRepoPath, "rev-parse", "origin/main");

    // b has its own commit, c has uncommitted changes.
    writeFileSync(join(b.path, "b.txt"), "b\n");
    git(b.path, "add", "-A");
    git(b.path, "commit", "-q", "-m", "b work");
    const bHead = git(b.path, "rev-parse", "HEAD");
    writeFileSync(join(c.path, "a.txt"), "edited\n");
    const cHead = git(c.path, "rev-parse", "HEAD");

    expect(await create("s-a")).toMatchObject({ ok: true, created: false });
    expect(git(a.path, "rev-parse", "HEAD")).toBe(advanced);
    expect(git(b.path, "rev-parse", "HEAD")).toBe(bHead);
    expect(git(c.path, "rev-parse", "HEAD")).toBe(cHead);
    expect(readFileSync(join(c.path, "a.txt"), "utf8")).toBe("edited\n");
    // Reusing b's and c's worktrees leaves them alone too (b is ahead, c is dirty).
    await create("s-b");
    await create("s-c");
    expect(git(b.path, "rev-parse", "HEAD")).toBe(bHead);
    expect(git(c.path, "rev-parse", "HEAD")).toBe(cHead);
    expect(git(sharedRepoPath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  it("refuses the default branch, unsafe branch names and a directory that is not a worktree", async () => {
    const { create, sourceCodeRoot, projectId } = setup();
    expect(await create("s-1", { branchName: "main" })).toMatchObject({ ok: false });
    expect(await create("s-1", { branchName: "rf/../x" })).toMatchObject({ ok: false });
    expect(await create("../x")).toMatchObject({ ok: false });
    const stray = sessionWorktreePath(sourceCodeRoot, projectId, "s-9");
    mkdirSync(stray, { recursive: true });
    writeFileSync(join(stray, "keep.txt"), "mine\n");
    const result = await create("s-9");
    expect(result.ok).toBe(false);
    expect(readFileSync(join(stray, "keep.txt"), "utf8")).toBe("mine\n");
  });

  it("removes a clean worktree and keeps its branch", async () => {
    const { sharedRepoPath, git, create, remove } = setup();
    const made = await create("s-1");
    if (!made.ok) throw new Error("worktree");
    writeFileSync(join(made.path, "done.txt"), "done\n");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "-m", "done");
    expect(remove("s-1")).toEqual({ ok: true, removed: true, rescueBranch: undefined });
    expect(existsSync(made.path)).toBe(false);
    expect(git(sharedRepoPath, "branch", "--list", "rf/session-s-1")).toContain("rf/session-s-1");
    expect(git(sharedRepoPath, "worktree", "list", "--porcelain")).not.toContain("s-1");
    expect(remove("s-1")).toEqual({ ok: true, removed: false });
  });

  it("commits uncommitted and untracked changes to a rescue branch before removing, and never moves a branch onto it", async () => {
    const { sharedRepoPath, git, create, remove, projectId } = setup();
    const made = await create("s-1");
    if (!made.ok) throw new Error("worktree");
    writeFileSync(join(made.path, "a.txt"), "edited\n");
    writeFileSync(join(made.path, "untracked.txt"), "new file\n");

    const removed = remove("s-1");
    expect(removed.ok && removed.removed).toBe(true);
    const rescue = removed.ok ? removed.rescueBranch : undefined;
    expect(rescue).toMatch(/^rf\/rescued-session-s-1-\d{8}T\d{6}$/);
    expect(existsSync(made.path)).toBe(false);
    expect(git(sharedRepoPath, "show", `${rescue}:a.txt`)).toBe("edited");
    expect(git(sharedRepoPath, "show", `${rescue}:untracked.txt`)).toBe("new file");
    expect(findRescueBranch(projectId, sharedRepoPath, "s-1", "real")).toBe(rescue);

    const again = await create("s-1");
    // A resumed session starts from its own branch: the rescued work stays where it is.
    expect(again).toMatchObject({ ok: true, created: true });
    expect(again.ok && existsSync(join(again.path, "untracked.txt"))).toBe(false);
    expect(git(sharedRepoPath, "rev-parse", "refs/heads/rf/session-s-1")).toBe(git(sharedRepoPath, "rev-parse", "origin/main"));
    expect(findRescueBranch(projectId, sharedRepoPath, "s-1", "real")).toBe(rescue);
  });

  it("does not start a missing session branch from a rescue branch", async () => {
    const { sharedRepoPath, git, create, remove } = setup();
    const made = await create("s-1");
    if (!made.ok) throw new Error("worktree");
    writeFileSync(join(made.path, "untracked.txt"), "new file\n");
    remove("s-1");
    git(sharedRepoPath, "branch", "-D", "rf/session-s-1");

    const again = await create("s-1");
    expect(again.ok && existsSync(join(again.path, "untracked.txt"))).toBe(false);
  });

  it("refuses a rescue branch as a session's branch or base", async () => {
    const { sharedRepoPath, git, create } = setup();
    git(sharedRepoPath, "branch", "rf/rescued-session-s-0-20260101T000000");
    const rescue = "rf/rescued-session-s-0-20260101T000000";
    expect(await create("s-1", { branchName: rescue })).toMatchObject({ ok: false });
    expect(await create("s-2", { baseBranch: rescue })).toMatchObject({ ok: false });
  });

  it("never pushes a rescue branch, by name or as the checkout's HEAD", async () => {
    const { sharedRepoPath, git, create, projectId } = setup();
    const made = await create("s-1");
    if (!made.ok) throw new Error("worktree");
    // What a removal that failed after the rescue commit leaves behind.
    const rescue = "rf/rescued-session-s-1-20260101T000000";
    git(made.path, "checkout", "-q", "-b", rescue);
    writeFileSync(join(made.path, "secret-wip.txt"), "wip\n");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "-m", "rescued");
    const input = { projectId, githubOrg: "acme", githubRepoName: "repo", defaultBranch: "main", fallbackBranch: "rf/session-s-1", accessToken: "t", mode: "real" as const };
    for (const attempt of [
      { parentRepositoryPath: made.path },
      { parentRepositoryPath: sharedRepoPath, branch: rescue },
      // Even when a record names it as the session's branch.
      { parentRepositoryPath: sharedRepoPath, branch: rescue, reviewBranches: [rescue] }
    ]) {
      expect(pushSessionBranch({ ...input, ...attempt })).toMatchObject({ ok: false, errorDescription: `Refusing to push branch "${rescue}".` });
    }
  });

  it("rescues untracked files even when the checkout's config hides them from status", async () => {
    const { sharedRepoPath, git, create, remove } = setup();
    const made = await create("s-1");
    if (!made.ok) throw new Error("worktree");
    git(sharedRepoPath, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(made.path, "untracked.txt"), "keep me\n");
    const removed = remove("s-1");
    expect(removed.ok && removed.rescueBranch).toBeTruthy();
    expect(git(sharedRepoPath, "show", `${removed.ok ? removed.rescueBranch : ""}:untracked.txt`)).toBe("keep me");
  });

  it("recreates a removed worktree from the committed branch", async () => {
    const { git, create, remove } = setup();
    const made = await create("s-1");
    if (!made.ok) throw new Error("worktree");
    writeFileSync(join(made.path, "c.txt"), "c\n");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "-m", "c");
    remove("s-1");
    const again = await create("s-1");
    expect(again.ok && readFileSync(join(again.path, "c.txt"), "utf8")).toBe("c\n");
  });

  it("reconciles at boot: removes worktrees of sessions that no longer exist, never those of existing ones", async () => {
    const { sharedRepoPath, git, create, projectId, sourceCodeRoot } = setup();
    const keep = await create("s-keep");
    const gone = await create("s-gone");
    if (!keep.ok || !gone.ok) throw new Error("worktrees");
    writeFileSync(join(gone.path, "unsaved.txt"), "do not lose\n");
    writeFileSync(join(keep.path, "unsaved.txt"), "mine\n");

    const outcome = reconcileProjectWorktrees({ projectId, sourceCodeRoot, existingSessionIds: new Set(["s-keep"]), mode: "real" });
    expect(outcome).toEqual({ removed: ["s-gone"], kept: ["s-keep"], failed: [] });
    expect(existsSync(gone.path)).toBe(false);
    expect(readFileSync(join(keep.path, "unsaved.txt"), "utf8")).toBe("mine\n");
    const rescue = findRescueBranch(projectId, sharedRepoPath, "s-gone", "real");
    expect(git(sharedRepoPath, "show", `${rescue}:unsaved.txt`)).toBe("do not lose");
  });

  it("refuses network commands in a checkout, so none can fall back to running there", () => {
    const { sharedRepoPath, projectId } = setup();
    for (const args of [["fetch", "origin"], ["push", "origin", "main"], ["ls-remote", "origin"], ["submodule", "update", "--init"]]) {
      expect(runGit({ projectId, cwd: sharedRepoPath, args, mode: "real" })).toMatchObject({ ok: false, errorDescription: expect.stringContaining("cannot run in a checkout") });
    }
  });

  describe("pushing a session's branch", () => {
    const pushFrom = (path: string, projectId: string, extra: { branch?: string } = {}) =>
      pushSessionBranch({
        projectId,
        parentRepositoryPath: path,
        githubOrg: "o",
        githubRepoName: "r",
        defaultBranch: "main",
        fallbackBranch: "rf/session-fallback",
        reviewBranches: ["rf/session-s-1"],
        accessToken: "secret-token",
        mode: "real",
        ...extra
      });

    it("looks at the worktree's own branch, not the shared checkout's", async () => {
      const { sharedRepoPath, git, create, projectId } = setup();
      const made = await create("s-1");
      if (!made.ok) throw new Error("worktree");
      expect(pushFrom(made.path, projectId)).toEqual({ ok: true, value: { pushed: false, branch: "rf/session-s-1", reason: "nothing_to_push" } });
      writeFileSync(join(made.path, "w.txt"), "w\n");
      git(made.path, "add", "-A");
      git(made.path, "commit", "-q", "-m", "w");
      // The shared checkout stays on main with nothing to push; the worktree's commit is what would be pushed.
      expect(pushFrom(sharedRepoPath, projectId)).toEqual({ ok: true, value: { pushed: false, branch: "main", reason: "nothing_to_push" } });
      git(made.path, "config", "http.proxy", "http://127.0.0.1:9");
      const result = pushFrom(made.path, projectId);
      expect(!result.ok && result.errorDescription).toContain("http.proxy"); // reached the push stage, stopped by the config guard
    });

    it("pushes a named branch from the shared checkout once its worktree is gone, never the default branch", async () => {
      const { sharedRepoPath, git, create, remove, projectId } = setup();
      const made = await create("s-1");
      if (!made.ok) throw new Error("worktree");
      writeFileSync(join(made.path, "w.txt"), "w\n");
      git(made.path, "add", "-A");
      git(made.path, "commit", "-q", "-m", "w");
      remove("s-1");
      expect(pushFrom(sharedRepoPath, projectId, { branch: "main" })).toMatchObject({ ok: false });
      expect(pushFrom(sharedRepoPath, projectId, { branch: "-bad" })).toMatchObject({ ok: false });
      git(sharedRepoPath, "config", "http.proxy", "http://127.0.0.1:9");
      const result = pushFrom(sharedRepoPath, projectId, { branch: "rf/session-s-1" });
      expect(!result.ok && result.errorDescription).toContain("http.proxy");
    });
  });
});
