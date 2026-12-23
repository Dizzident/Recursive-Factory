/**
 * Ways an independent review got past the first version of the filtered push (lib/git-protected-paths.ts).
 * Real git against local repositories (no network). As root the project user could not read the temp dir.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pushReviewBranchToGitHub, setGitRemoteUrlForTests } from "@/lib/git-network";
import type { GitHubRepository } from "@/lib/git-network";
import { cloneOrUpdateParentRepository, commitAndPushParent, pushSessionBranch } from "@/lib/git-runtime";
import { makeTempDir, removeTempDirs } from "./temp";

interface Spawn {
  args: string[];
  env: Record<string, string | undefined>;
}

// The setup file already loaded the modules under test: drop them, so they are loaded again with the recorder in place.
const recorded = vi.hoisted(() => {
  vi.resetModules();
  return { spawns: [] as Spawn[] };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawnSync = ((command: string, args: string[], options: { env?: Spawn["env"] }) => {
    recorded.spawns.push({ args: [command, ...args], env: { ...options?.env } });
    return actual.spawnSync(command, args, options as never);
  }) as typeof actual.spawnSync;
  return { ...actual, spawnSync, default: { ...actual, spawnSync } };
});

const TOKEN = "tok-secret-4711";
const PROJECT = "p-git-protected-test";
const BRANCH = "rf/session-s-1";
const INTEGRATION = "rf/integration";

let root: string;
let parentPath: string;
let seed: string;
let storagePath: string;

const remotePath = () => join(root, "remote.git");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function write(cwd: string, file: string, content: string) {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), content);
}

/** Writes (string), or deletes (null), files and commits everything. */
function commit(cwd: string, files: Record<string, string | null>, message = "change"): string {
  for (const [file, content] of Object.entries(files)) {
    if (content === null) rmSync(join(cwd, file), { recursive: true });
    else write(cwd, file, content);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

const lines = (...rows: string[]) => `${rows.join("\n")}\n`;
const APP = lines("a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9");

/** "GitHub" with one commit on main, and a clone of it as the checkout the agent works in. */
function setup(files: Record<string, string | null> = {}) {
  git(root, "init", "--bare", "-q", "-b", "main", remotePath());
  seed = join(root, "seed");
  git(root, "init", "-q", "-b", "main", seed);
  commit(seed, { "README.md": "readme\n", "app.txt": APP, ".github/workflows/ci.yml": "ci 1\n", ".github/workflows/other.yml": "other 1\n", ...files }, "first");
  git(seed, "push", "-q", remotePath(), "main");
  expect(cloneOrUpdateParentRepository({ ...connection, storagePath, projectId: PROJECT, defaultBranch: "main" })).toMatchObject({ ok: true });
  git(parentPath, "checkout", "-q", "-b", BRANCH);
}

/** Commits on GitHub's main. */
function onMain(files: Record<string, string | null>, message = "main change") {
  git(seed, "checkout", "-q", "main");
  const id = commit(seed, files, message);
  git(seed, "push", "-q", remotePath(), "main");
  return id;
}

/** A person merges a pushed branch into main on GitHub. */
function mergeIntoMain(branch = BRANCH, mode: "merge" | "squash" = "merge") {
  git(seed, "checkout", "-q", "main");
  git(seed, "fetch", "-q", remotePath(), branch);
  if (mode === "merge") git(seed, "merge", "-q", "--no-ff", "--no-edit", "FETCH_HEAD");
  else {
    git(seed, "merge", "--squash", "FETCH_HEAD");
    git(seed, "commit", "-q", "-m", "squashed");
  }
  git(seed, "push", "-q", remotePath(), "main");
}

const connection = { githubOrg: "o", githubRepoName: "r", accessToken: TOKEN, mode: "real" as const };

function push(branch = BRANCH, extra: { reviewBranches?: string[]; fallbackBranch?: string } = {}) {
  git(parentPath, "checkout", "-q", branch);
  return pushSessionBranch({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, defaultBranch: "main", fallbackBranch: branch, ...extra });
}

const remoteHead = (branch = BRANCH) => git(remotePath(), "rev-parse", `refs/heads/${branch}`);
const remoteHas = (branch = BRANCH) => {
  try {
    remoteHead(branch);
    return true;
  } catch {
    return false;
  }
};
const show = (ref: string, path: string) => git(remotePath(), "show", `${ref}:${path}`);
/** Every protected entry of a commit on GitHub, as `mode type id path`. */
const protectedFiles = (ref: string) =>
  git(remotePath(), "ls-tree", "-r", "--full-tree", ref)
    .split("\n")
    .filter((line) => /\t(\.github(\/|$)|codeowners$|docs\/codeowners$)/i.test(line));

function held(result: ReturnType<typeof push>) {
  expect(result).toMatchObject({ ok: true });
  return result.ok ? (result.value.held?.names ?? []) : [];
}

/** The review branch on GitHub holds the branch's other work and exactly main's protected files. */
function expectFiltered(branch = BRANCH) {
  expect(protectedFiles(remoteHead(branch))).toEqual(protectedFiles("refs/heads/main"));
}

beforeEach(() => {
  root = makeTempDir("rf-protected-");
  storagePath = join(root, "code");
  parentPath = join(storagePath, PROJECT, "repo");
  vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "mirrors-root"));
  vi.stubEnv("RF_STRICT_PROJECT_USERS", "0");
  setGitRemoteUrlForTests(() => remotePath());
  recorded.spawns.length = 0;
});

afterEach(() => {
  // Only fetch, ls-remote and push ever get the key: no detector or derivation git process does.
  const home = join(root, "mirrors-root", "home");
  for (const spawn of recorded.spawns) {
    if (spawn.env.GIT_CONFIG_VALUE_0) {
      expect(spawn.env.HOME).toBe(home);
      expect(["fetch", "ls-remote", "push"].some((command) => spawn.args.includes(command))).toBe(true);
    }
    expect(spawn.args.join("\0")).not.toContain(TOKEN);
  }
  setGitRemoteUrlForTests(undefined);
  vi.unstubAllEnvs();
  removeTempDirs();
});

/** A merge with a parentless empty commit, resolved to the tip without `paths`: absent, as that parent has it. */
function mergeOrphanDeleting(paths: string[]) {
  const empty = execFileSync("git", ["mktree"], { cwd: parentPath, input: "", encoding: "utf8" }).trim();
  const orphan = git(parentPath, "commit-tree", "-m", "orphan", empty);
  for (const path of paths) git(parentPath, "rm", "-q", "-r", path);
  const merge = git(parentPath, "commit-tree", "-m", "merge", "-p", "HEAD", "-p", orphan, git(parentPath, "write-tree"));
  git(parentPath, "reset", "-q", "--hard", merge);
}

const files = (ref: string) => git(remotePath(), "ls-tree", "-r", "--name-only", ref).split("\n");
const OWNERS = { CODEOWNERS: "* @sec\n", "docs/CODEOWNERS": "* @docs\n" };

describe.skipIf(process.getuid?.() === 0)("protected files removed through a parentless commit", () => {
  it("keeps the default branch's protected files on the review branch and after merging it", () => {
    setup(OWNERS);
    commit(parentPath, { "code.txt": "work\n" });
    mergeOrphanDeleting([".github", "CODEOWNERS", "docs/CODEOWNERS"]);
    expect(held(push()).sort()).toEqual([".github/workflows/ci.yml", ".github/workflows/other.yml", "CODEOWNERS", "docs/CODEOWNERS"]);
    expectFiltered();
    mergeIntoMain();
    expect(files("main")).toEqual(expect.arrayContaining([".github/workflows/ci.yml", "CODEOWNERS", "docs/CODEOWNERS", "code.txt"]));
  });

  it("refuses the parent's default-branch push", () => {
    setup(OWNERS);
    git(parentPath, "checkout", "-q", "main");
    mergeOrphanDeleting([".github", "CODEOWNERS"]);
    write(parentPath, "note.txt", "note\n");
    const before = remoteHead("main");
    const result = commitAndPushParent({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, defaultBranch: "main", message: "note" });
    expect(result).toMatchObject({ ok: false, errorDescription: expect.stringContaining("Refusing to push the default branch") });
    expect(remoteHead("main")).toBe(before);
  });
});

describe.skipIf(process.getuid?.() === 0)("what the default branch took from earlier filtered pushes", () => {
  const workflow = { ".github/workflows/mine.yml": "m\n" };

  it.each(["reset", "merge"])("keeps work that only a superseded filtered push had (%s back to it)", (how) => {
    setup();
    const first = commit(parentPath, { "x.txt": "X\n", ...workflow });
    held(push());
    git(parentPath, "reset", "-q", "--hard", "main");
    commit(parentPath, { "y.txt": "Y\n", ...workflow });
    held(push());
    mergeIntoMain();
    if (how === "reset") git(parentPath, "reset", "-q", "--hard", first);
    else git(parentPath, "merge", "-q", "--no-edit", first);
    commit(parentPath, { "z.txt": "Z\n" });
    held(push());
    expect(files(BRANCH)).toEqual(expect.arrayContaining(["x.txt", "z.txt"]));
    mergeIntoMain();
    expect(files("main")).toEqual(expect.arrayContaining(["x.txt", "y.txt", "z.txt"]));
  });

  it("counts a filtered branch that a person fast-forwarded the default branch to", () => {
    setup();
    commit(parentPath, { "app.txt": APP.replace("a5", "first"), ...workflow });
    held(push());
    git(seed, "fetch", "-q", remotePath(), BRANCH);
    git(seed, "merge", "-q", "--ff-only", "FETCH_HEAD");
    git(seed, "push", "-q", remotePath(), "main");
    onMain({ "later.txt": "later\n" });
    commit(parentPath, { "app.txt": APP.replace("a5", "second") });
    held(push());
    expect(show(BRANCH, "app.txt")).toBe(APP.replace("a5", "second").trim());
  });
});
