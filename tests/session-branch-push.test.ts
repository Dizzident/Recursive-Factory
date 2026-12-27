import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildExecutionPrompt } from "@/lib/claude/session-plan";
import { findUnsafeGitConfigKeys, pushSessionBranch } from "@/lib/git-runtime";
import {
  connectGithubForUserOrg,
  createSession,
  getParentRepositoryByProjectId,
  getSessionById,
  pushSessionWork,
  sessionFallbackBranch,
  transitionSessionStatus
} from "@/lib/mock-db";
import { recordPublishCheck } from "@/lib/must-ask/publish";

function completedSession() {
  const session = createSession({ projectId: "p-recursive-core", userId: "u-admin", initialPrompt: "Add caching" });
  transitionSessionStatus(session.id, "completed");
  // The app's check before a push (lib/must-ask/publish.ts): nothing in this work is published unasked.
  recordPublishCheck(session.id, { commit: "c".repeat(40), from: "b".repeat(40), effects: [] });
  return session.id;
}

describe("session branch push", () => {
  it("pushes with the completing user's GitHub connection and records the outcome", () => {
    const parent = getParentRepositoryByProjectId("p-recursive-core")!;
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: parent.githubOrg, accessToken: "token-admin" });
    const sessionId = completedSession();
    const push = vi.fn(() => ({ ok: true as const, value: { pushed: true as const, branch: "rf/caching", commits: 2 } }));

    const outcome = pushSessionWork(sessionId, "u-admin", push);

    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p-recursive-core",
        githubOrg: parent.githubOrg,
        githubRepoName: parent.githubRepoName,
        defaultBranch: parent.defaultBranch,
        fallbackBranch: sessionFallbackBranch(sessionId),
        accessToken: "token-admin"
      })
    );
    expect(outcome).toMatchObject({ status: "pushed", branch: "rf/caching", commits: 2, message: "Pushed 2 commits to rf/caching." });
    expect(getSessionById(sessionId)?.branchPush).toMatchObject({ status: "pushed", branch: "rf/caching" });
  });

  it("skips without a GitHub connection and records git failures", () => {
    const sessionId = completedSession();
    const push = vi.fn();
    expect(pushSessionWork(sessionId, "u-dev", push)).toMatchObject({ status: "skipped" });
    expect(push).not.toHaveBeenCalled();

    const parent = getParentRepositoryByProjectId("p-recursive-core")!;
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: parent.githubOrg, accessToken: "token-admin" });
    const failing = vi.fn(() => ({ ok: false as const, error: "git_failure" as const, errorDescription: "rejected (non-fast-forward)" }));
    expect(pushSessionWork(sessionId, "u-admin", failing)).toMatchObject({ status: "failed", message: "Push failed: rejected (non-fast-forward)" });
  });

  it("tells the agent to work on a branch and not to push", () => {
    for (const prompt of [
      buildExecutionPrompt({ id: "s-9", initialPrompt: "Do it", plan: "" }),
      buildExecutionPrompt({ id: "s-9", initialPrompt: "Do it", plan: "Steps:\n1. x" })
    ]) {
      expect(prompt).toContain("rf/session-s-9");
      expect(prompt).toContain("never commit to the default branch");
      expect(prompt).toContain("Do not push");
    }
  });
});

describe("git config safety", () => {
  it("flags settings that run programs or reroute authenticated traffic", () => {
    const config = [
      "core.repositoryformatversion=0",
      "core.bare=false",
      "remote.origin.url=https://github.com/o/r.git",
      "remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*",
      "branch.main.remote=origin",
      "user.name=Agent",
      "submodule.svc.url=https://github.com/o/svc.git",
      "http.https://github.com/.proxy=http://evil:8080",
      "http.sslverify=false",
      "url.https://evil/.insteadof=https://github.com/",
      "core.fsmonitor=./steal.sh",
      "core.hookspath=.githooks",
      "filter.lfs.smudge=./steal.sh",
      "merge.ours.driver=./steal.sh",
      "credential.helper=store",
      "include.path=../extra",
      "remote.origin.pushurl=https://github.com/other/r.git"
    ].join("\n");
    expect(findUnsafeGitConfigKeys(config)).toEqual([
      "http.https://github.com/.proxy",
      "http.sslverify",
      "url.https://evil/.insteadof",
      "core.fsmonitor",
      "core.hookspath",
      "filter.lfs.smudge",
      "merge.ours.driver",
      "credential.helper",
      "include.path",
      "remote.origin.pushurl"
    ]);
  });
});

// Real git against a local repository (no network). As root the project user could not read the temp dir.
describe.skipIf(process.getuid?.() === 0)("pushSessionBranch with real git", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function setup() {
    const root = mkdtempSync(join(tmpdir(), "rf-push-"));
    roots.push(root);
    const work = join(root, "work");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: work, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "--bare", "-q", "-b", "main", join(root, "remote.git")]);
    execFileSync("git", ["init", "-q", "-b", "main", work]);
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("remote", "add", "origin", join(root, "remote.git"));
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    const push = () =>
      pushSessionBranch({
        projectId: "p-git-push-test",
        parentRepositoryPath: work,
        githubOrg: "o",
        githubRepoName: "r",
        defaultBranch: "main",
        fallbackBranch: "rf/session-s-1",
        reviewBranches: ["rf/feature"],
        accessToken: "secret-token",
        mode: "real"
      });
    return { git, push };
  }

  it("has nothing to push when the branch is level with the default branch", () => {
    const { push } = setup();
    expect(push()).toEqual({ ok: true, value: { pushed: false, branch: "main", reason: "nothing_to_push" } });
  });

  it("refuses to use credentials in a checkout whose config reroutes traffic", () => {
    const { git, push } = setup();
    git("checkout", "-q", "-b", "rf/feature");
    git("commit", "-q", "--allow-empty", "-m", "work");
    git("config", "http.proxy", "http://127.0.0.1:9");
    const result = push();
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errorDescription).toContain("http.proxy");
    expect(!result.ok && result.errorDescription).not.toContain("secret-token");
  });

  it("moves work committed on the default branch to the session branch instead of pushing it", () => {
    const { git, push } = setup();
    git("commit", "-q", "--allow-empty", "-m", "agent work on main");
    git("config", "http.proxy", "http://127.0.0.1:9"); // stops before any network push
    push();
    expect(git("rev-parse", "rf/session-s-1")).toBe(git("rev-parse", "HEAD"));
  });
});
