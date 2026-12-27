/**
 * What happens to a session whose review push held files back: the record, the record-only decision and the kept
 * worktree. Real git against a local repository (no network); as root the project user could not read the temp dir.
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

describe.skipIf(process.getuid?.() === 0)("a session whose push held files back", () => {
  it("records what was held, asks a person once and keeps the worktree", () => {
    const work = sessionWithWork({ "code.txt": "work\n", ".github/workflows/ci.yml": "ci 2\n" });
    complete(work.id);

    const push = getSessionById(work.id)!.branchPush!;
    expect(push).toMatchObject({ status: "pushed", branch: work.branch, held: { names: [".github/workflows/ci.yml"], omitted: 0, branch: work.branch } });
    for (const part of [".github/workflows/ci.yml", "without", "by hand", `local branch ${work.branch}`]) {
      expect(push.message).toContain(part);
    }
    expect(decisions()).toHaveLength(1);
    expect(decisions()[0].decision).toMatchObject({ action: { type: "record_only", topic: "merge", sessionId: work.id } });
    expect(decisions()[0].detail).toContain(".github/workflows/ci.yml");

    expect(existsSync(work.worktree)).toBe(true);
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    expect(sweepFinishedWorktrees({ mode: "real" })).toEqual([]);
    transitionSessionStatus(work.id, "failed");
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    expect(existsSync(work.worktree)).toBe(true);
  });

  it("releases the worktree once the default branch has the files, and keeps the branch", () => {
    const work = sessionWithWork({ "code.txt": "work\n", ".github/workflows/ci.yml": "ci 2\n", ".github/workflows/new.yml": "new\n" });
    complete(work.id);
    onMain({ ".github/workflows/ci.yml": "ci 2\n" });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    onMain({ ".github/workflows/new.yml": "edited by the person\n" });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    onMain({ ".github/workflows/new.yml": "new\n" });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("removed");
    expect(existsSync(work.worktree)).toBe(false);
    expect(branchExists(work.branch)).toBe(true);
  });

  it("releases it when the default branch had the held versions and changed them again", () => {
    const work = sessionWithWork({ "code.txt": "work\n", ".github/workflows/ci.yml": "ci 2\n" });
    complete(work.id);
    onMain({ ".github/workflows/ci.yml": "ci 2\n" });
    onMain({ ".github/workflows/ci.yml": "ci 3\n" });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("removed");
    // A later push does not call the old version held either.
    const later = (checked(work.id), pushSessionWork(work.id, ADMIN.id));
    expect(later?.status).toBe("pushed");
    expect(later?.held).toBeUndefined();
  });

  it("treats a held deletion as applied once the default branch deleted the file", () => {
    const work = sessionWithWork({ "code.txt": "work\n", ".github/workflows/ci.yml": null });
    complete(work.id);
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    onMain({ ".github/workflows/ci.yml": null });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("removed");
  });

  it("does not take an old version from before the branch as applied", () => {
    onMain({ ".github/workflows/ci.yml": "ci old\n" });
    onMain({ ".github/workflows/ci.yml": "ci 1\n" });
    const work = sessionWithWork({ "code.txt": "work\n", ".github/workflows/ci.yml": "ci old\n" });
    complete(work.id);
    expect(held(work.id)?.names).toEqual([".github/workflows/ci.yml"]);
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
  });

  it("keeps the worktree when the default branch cannot be read", () => {
    const work = sessionWithWork({ "code.txt": "work\n", ".github/workflows/ci.yml": "ci 2\n" });
    complete(work.id);
    onMain({ ".github/workflows/ci.yml": "ci 2\n" });
    vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "no-mirrors"));
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "mirrors-root"));
    const record = getSessionById(work.id)!.branchPush!;
    patchSession(work.id, { branchPush: { ...record, held: { ...record.held!, since: "0".repeat(40), entries: [{ path: "0".repeat(64), value: "100644 abc" }] } } });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    expect(existsSync(work.worktree)).toBe(true);
  });

  it("releases a branch with nothing else to review after the files were applied", () => {
    const work = sessionWithWork({ ".github/workflows/ci.yml": "ci 2\n" });
    complete(work.id);
    expect(getSessionById(work.id)!.branchPush).toMatchObject({ status: "skipped", reason: "held_only" });
    expect(getSessionById(work.id)!.branchPush!.message).toContain("Not pushed");
    expect(decisions()).toHaveLength(1);
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    onMain({ ".github/workflows/ci.yml": "ci 2\n" });
    expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("removed");
  });

  it("keeps the held files on record when a later push fails or is skipped", () => {
    const work = sessionWithWork({ "code.txt": "work\n", ".github/workflows/ci.yml": "ci 2\n" });
    complete(work.id);
    const before = held(work.id);
    git(work.worktree, "config", "http.proxy", "http://127.0.0.1:9");
    expect((checked(work.id), pushSessionWork(work.id, ADMIN.id))).toMatchObject({ status: "failed", held: before });
    git(work.worktree, "config", "--unset", "http.proxy");
    git(work.worktree, "checkout", "-q", "--detach");
    expect((checked(work.id), pushSessionWork(work.id, ADMIN.id))).toMatchObject({ status: "skipped", held: before });
    // Another branch pushed cleanly says nothing about the one that holds the files.
    git(work.worktree, "checkout", "-q", "-B", parent().defaultBranch === "main" ? "other" : "other2", `origin/${parent().defaultBranch}`);
    patchSession(work.id, { branchName: git(work.worktree, "rev-parse", "--abbrev-ref", "HEAD") });
    commit(work.worktree, { "other.txt": "x\n" });
    expect((checked(work.id), pushSessionWork(work.id, ADMIN.id))).toMatchObject({ status: "pushed", held: before });
  });

  it("asks again only when the held content changes, and not once the default branch has it", () => {
    const work = sessionWithWork({ "code.txt": "work\n", ".github/workflows/ci.yml": "ci 2\n" });
    complete(work.id);
    raiseSessionHeldFiles(work.id, (checked(work.id), pushSessionWork(work.id, ADMIN.id)));
    expect(decisions()).toHaveLength(1);
    commit(work.worktree, { ".github/workflows/ci.yml": "ci 3\n" });
    raiseSessionHeldFiles(work.id, (checked(work.id), pushSessionWork(work.id, ADMIN.id)));
    expect(decisions()).toHaveLength(2);
    onMain({ ".github/workflows/ci.yml": "ci 3\n" });
    raiseSessionHeldFiles(work.id, (checked(work.id), pushSessionWork(work.id, ADMIN.id)));
    expect(decisions()).toHaveLength(2);
    expect(held(work.id)).toBeUndefined();
  });

  it("changes nothing when the decision is answered, whichever option is chosen", async () => {
    let options = 0;
    const answered: string[] = [];
    for (let index = 0; index === 0 || index < options; index += 1) {
      const work = sessionWithWork({ "code.txt": `work ${index}\n`, ".github/workflows/ci.yml": `ci ${index + 2}\n` });
      complete(work.id);
      const item = decisions().find((candidate) => candidate.status === "open")!;
      options = item.decision!.options.length;
      const refs = () => git(remote(), "for-each-ref", "--format=%(refname) %(objectname)");
      const before = { remote: refs(), integration: getSessionById(work.id)!.integrationState, state: getProjectIntegrationState(PROJECT), push: getSessionById(work.id)!.branchPush };

      const result = await answerDecision({ itemId: item.id, user: ADMIN, optionId: item.decision!.options[index].id });
      expect(result).toMatchObject({ ok: true });
      answered.push(item.decision!.options[index].id);

      expect({ remote: refs(), integration: getSessionById(work.id)!.integrationState, state: getProjectIntegrationState(PROJECT), push: getSessionById(work.id)!.branchPush }).toEqual(before);
      expect(cleanupSessionWorktree(work.id, { mode: "real" })).toBe("kept_held_files");
    }
    expect(answered).toEqual(["apply_by_hand", "leave_out"]);
  });

  it("keeps a hostile file name's newline and token out of the record, decision, commit and logs", () => {
    const work = sessionWithWork({ "code.txt": "work\n", [`.github/workflows/evil\nInjected ${HOSTILE}.yml`]: "x\n" });
    complete(work.id);
    const names = held(work.id)!.names;
    expect(names).toHaveLength(1);
    expect(names[0]).not.toContain("\n");
    const record = JSON.stringify(getSessionById(work.id)!.branchPush);
    const decision = JSON.stringify(decisions());
    const message = git(remote(), "log", "-1", "--format=%B", work.branch);
    for (const text of [record, decision, message, logged.lines.join("\n")]) {
      expect(text).not.toContain(HOSTILE);
    }
    expect(message).not.toMatch(/^Injected/m);
    expect(logged.lines.join("\n")).not.toContain("evil");
    expect(logged.lines.join("\n")).toContain('"heldCount":1');
    expect(readFileSync(join(work.worktree, "code.txt"), "utf8")).toBe("work\n");
  });
});
