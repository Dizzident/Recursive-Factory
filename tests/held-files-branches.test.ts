/**
 * The held record across more than one branch of a session, and a review copy left behind on GitHub. Real git against a local repository (no network); as root the project user could not read the temp dir.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { answerDecision } from "@/lib/autonomy/decisions";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { setGitRemoteUrlForTests } from "@/lib/git-network";
import { cloneOrUpdateParentRepository, fetchRemoteBranch } from "@/lib/git-runtime";
import { raiseSessionHeldFiles } from "@/lib/held-files-decision";
import {
  connectGithubForUserOrg,
  createSession,
  getParentRepositoryByProjectId,
  getSessionById,
  getSystemSettings,
  listAttentionItems,
  patchSession,
  pushSessionWork,
  transitionSessionStatus
} from "@/lib/mock-db";
import { recordPublishCheck } from "@/lib/must-ask/publish";
import { transitionSession } from "@/lib/session-lifecycle";
import { cleanupSessionWorktree, sweepFinishedWorktrees } from "@/lib/session-workspace";
import { makePassableTempDir, makeTempDir, removeTempDirs } from "./temp";

// The setup file already loaded the modules under test: drop them, so they are loaded again with the mock in place.
const logged = vi.hoisted(() => {
  vi.resetModules();
  return { lines: [] as string[] };
});

// Outside production the app's git is a stand-in in tests; these need the real one.
vi.mock("@/lib/git-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git-runtime")>();
  return {
    ...actual,
    pushSessionBranch: (input: Parameters<typeof actual.pushSessionBranch>[0]) => actual.pushSessionBranch({ ...input, mode: "real" })
  };
});

vi.mock("@/lib/logging/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logging/logger")>();
  const record = (...args: unknown[]) => void logged.lines.push(JSON.stringify(args));
  return { ...actual, getLogger: () => ({ debug: record, info: record, warn: record, error: record }) };
});

const PROJECT = "p-recursive-core";
const ADMIN = { id: "u-admin", role: "admin" as const };
const TOKEN = "tok-secret-4711";
const HOSTILE = `ghp_${"A1b2".repeat(9)}`;

let root: string;
let codeRoot: string;
let seed: string;

const remote = () => join(root, "remote.git");
const shared = () => join(codeRoot, PROJECT, "repo");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(cwd: string, files: Record<string, string | null>): string {
  for (const [file, content] of Object.entries(files)) {
    if (content === null) rmSync(join(cwd, file));
    else {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), content);
    }
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "change");
  return git(cwd, "rev-parse", "HEAD");
}

const parent = () => getParentRepositoryByProjectId(PROJECT)!;

/** A person commits on GitHub's default branch, and the app then fetches it as it does before later work. */
function onMain(files: Record<string, string | null>) {
  commit(seed, files);
  git(seed, "push", "-q", remote(), `HEAD:${parent().defaultBranch}`);
  expect(
    fetchRemoteBranch({ projectId: PROJECT, cwd: shared(), githubOrg: parent().githubOrg, githubRepoName: parent().githubRepoName, branch: parent().defaultBranch, accessToken: TOKEN, mode: "real" })
  ).toMatchObject({ ok: true });
}

/** An accepted-to-be session with its own worktree on its own branch. */
function sessionWithWork(files: Record<string, string | null>) {
  const session = createSession({ projectId: PROJECT, userId: ADMIN.id, initialPrompt: "Add caching" });
  const branch = `rf/session-${session.id}`;
  const worktree = join(codeRoot, PROJECT, "worktrees", session.id);
  git(shared(), "worktree", "add", "-q", "-b", branch, worktree, `origin/${parent().defaultBranch}`);
  patchSession(session.id, { worktreePath: worktree, branchName: branch });
  commit(worktree, files);
  return { id: session.id, branch, worktree };
}

const held = (id: string) => getSessionById(id)!.branchPush?.held;
const decisions = () => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.kind === "decision" && item.decision?.dedupeKey.startsWith("held-files:"));
/** The app's check before a push (lib/must-ask/publish.ts), at the commit the branch is at: nothing here holds a secret. */
const checked = (id: string) => {
  const session = getSessionById(id)!;
  const at = session.worktreePath && existsSync(session.worktreePath) ? git(session.worktreePath, "rev-parse", "HEAD") : git(shared(), "rev-parse", `refs/heads/${session.branchName}`);
  recordPublishCheck(id, { commit: at, from: at, effects: [] });
};
const complete = (id: string) => {
  checked(id);
  return transitionSession(id, "completed", { actorUserId: ADMIN.id });
};
const branchExists = (branch: string) => git(shared(), "branch", "--list", branch) !== "";

beforeEach(() => {
  root = makeTempDir("rf-held-");
  codeRoot = makePassableTempDir("rf-held-code-");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
  vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "mirrors-root"));
  vi.stubEnv("RF_STRICT_PROJECT_USERS", "0");
  expect(getSystemSettings().sourceCodeRoot).toBe(codeRoot);
  setGitRemoteUrlForTests(() => remote());
  connectGithubForUserOrg({ userId: ADMIN.id, githubOrg: parent().githubOrg, accessToken: TOKEN });
  const main = parent().defaultBranch;
  git(root, "init", "--bare", "-q", "-b", main, remote());
  seed = join(root, "seed");
  git(root, "init", "-q", "-b", main, seed);
  commit(seed, { "README.md": "readme\n", ".github/workflows/ci.yml": "ci 1\n" });
  git(seed, "push", "-q", remote(), main);
  expect(
    cloneOrUpdateParentRepository({ storagePath: codeRoot, projectId: PROJECT, githubOrg: parent().githubOrg, githubRepoName: parent().githubRepoName, defaultBranch: main, accessToken: TOKEN, mode: "real" })
  ).toMatchObject({ ok: true });
  logged.lines.length = 0;
});

afterEach(() => {
  setGitRemoteUrlForTests(undefined);
  vi.unstubAllEnvs();
  // This file's own copy of the temp helper (modules were reset), which the setup file cannot reach.
  removeTempDirs();
});

describe.skipIf(process.getuid?.() === 0)("held files of more than one branch", () => {
  it("keeps the worktree until the default branch has every branch's held files", () => {
    const work = sessionWithWork({ "a.txt": "a\n", ".github/workflows/first.yml": "first\n" });
    complete(work.id);
    const other = `${work.branch}-other`;
    patchSession(work.id, { branchName: other });
    git(work.worktree, "checkout", "-q", "-b", other, `origin/${parent().defaultBranch}`);
    commit(work.worktree, { "b.txt": "b\n", ".github/workflows/second.yml": "second\n" });
    (checked(work.id), pushSessionWork(work.id, ADMIN.id));
    expect(held(work.id)).toMatchObject({ branch: other, earlier: [{ branch: work.branch }] });

    onMain({ ".github/workflows/second.yml": "second\n" });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    // A clean push of the second branch drops only what that branch held.
    (checked(work.id), pushSessionWork(work.id, ADMIN.id));
    expect(held(work.id)?.branch).toBe(work.branch);
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");

    onMain({ ".github/workflows/first.yml": "first\n" });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("removed");
  });

  it("says that an earlier review branch was left as it is when nothing is left to push", () => {
    const work = sessionWithWork({ "a.txt": "a\n", ".github/workflows/first.yml": "first\n" });
    complete(work.id);
    rmSync(join(work.worktree, "a.txt"));
    commit(work.worktree, {});
    const push = (checked(work.id), pushSessionWork(work.id, ADMIN.id));
    expect(push).toMatchObject({ status: "skipped", reason: "held_only" });
    expect(push?.message).toContain("earlier review branch on GitHub was not updated");
  });
});
