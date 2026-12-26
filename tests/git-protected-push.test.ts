/**
 * Filtered review pushes: `.github/**` and CODEOWNERS files are held back (lib/git-protected-paths.ts).
 * Real git against local repositories (no network). As root the project user could not read the temp dir.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import { PUSH_BRANCH_MOVED, pushReviewBranchToGitHub, setGitRemoteUrlForTests } from "@/lib/git-network";
import type { GitHubRepository } from "@/lib/git-network";
import { cloneOrUpdateParentRepository, commitAndPushParent, isOnGitHub, pushSessionBranch } from "@/lib/git-runtime";
import { ensureProjectUnixIdentity, resolveGitNetworkIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { makeTempDir, PASSABLE_MODE, removeTempDirs } from "./temp";

interface Spawn {
  args: string[];
  env: Record<string, string | undefined>;
}

// The setup file already loaded the modules under test: drop them, so they are loaded again with the recorder in place.
const recorded = vi.hoisted(() => {
  vi.resetModules();
  // `onSpawn` lets a test act between two git commands of one call.
  return { spawns: [] as Spawn[], onSpawn: undefined as ((args: string[]) => void) | undefined };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawnSync = ((command: string, args: string[], options: { env?: Spawn["env"] }) => {
    recorded.spawns.push({ args: [command, ...args], env: { ...options?.env } });
    recorded.onSpawn?.(args);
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
  recorded.onSpawn = undefined;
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

// Runs as root too: the checkout belongs to the project's user and the remote to the git user, as in the app.
describe("a push of a named commit", () => {
  const asRoot = process.getuid?.() === 0;

  it("is refused at the mirror when the branch moves after the first check, and sends nothing", () => {
    chmodSync(root, PASSABLE_MODE);
    vi.stubEnv("RF_SOURCE_CODE_ROOT", root);
    const identity = ensureProjectUnixIdentity(PROJECT);
    const as = asRoot ? { uid: identity.uid, gid: identity.gid, env: { ...process.env, HOME: identity.homeDir } } : {};
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: "pipe", ...as }).trim();
    const own = (path: string, uid: number, gid: number) => {
      if (asRoot) execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, path]);
    };
    for (const path of [parentPath, remotePath()]) mkdirSync(path, { recursive: true });
    if (asRoot) {
      for (const path of [storagePath, join(storagePath, PROJECT)]) chmodSync(path, 0o711);
    }
    own(parentPath, identity.uid, identity.gid);
    own(remotePath(), identity.uid, identity.gid);
    writeDefaultGitIdentity(identity);
    run(remotePath(), "init", "--bare", "-q", "-b", "main");
    run(parentPath, "init", "-q", "-b", "main");
    run(parentPath, "commit", "-q", "--allow-empty", "-m", "base");
    run(parentPath, "push", "-q", remotePath(), "main");
    run(parentPath, "update-ref", "refs/remotes/origin/main", "HEAD");
    run(parentPath, "checkout", "-q", "-b", INTEGRATION);
    run(parentPath, "commit", "-q", "--allow-empty", "-m", "checked");
    const checked = run(parentPath, "rev-parse", "HEAD");
    const unchecked = run(parentPath, "commit-tree", "-p", checked, "-m", "unchecked", `${checked}^{tree}`);
    const network = resolveGitNetworkIdentity();
    own(remotePath(), network.uid, network.gid);

    let moved = false;
    recorded.onSpawn = (args) => {
      // The mirror's fetch of the default branch: after the first check, before the branch is read to be sent.
      if (!moved && args.includes("+refs/heads/main:refs/heads/main")) {
        moved = true;
        run(parentPath, "update-ref", `refs/heads/${INTEGRATION}`, unchecked);
      }
    };
    const result = pushSessionBranch({
      ...connection,
      projectId: PROJECT,
      parentRepositoryPath: parentPath,
      defaultBranch: "main",
      fallbackBranch: INTEGRATION,
      branch: INTEGRATION,
      expectedCommit: checked
    });

    expect(moved).toBe(true);
    expect(result).toMatchObject({ ok: false, errorDescription: PUSH_BRANCH_MOVED });
    // Read as files: as root, git will not open another user's repository.
    expect(existsSync(join(remotePath(), "refs", "heads", "main"))).toBe(true);
    expect(existsSync(join(remotePath(), "refs", "heads", "rf", "integration"))).toBe(false);
  });
});

describe.skipIf(process.getuid?.() === 0)("filtered review push", () => {
  it("sends a branch only while it is at the commit the caller names", () => {
    setup();
    const checked = commit(parentPath, { "code.txt": "checked\n" });
    const later = commit(parentPath, { "code.txt": "unchecked\n" });
    const send = (expectedCommit: string) =>
      pushSessionBranch({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, defaultBranch: "main", fallbackBranch: BRANCH, branch: BRANCH, expectedCommit });

    expect(send(checked)).toMatchObject({ ok: false, errorDescription: PUSH_BRANCH_MOVED });
    expect(remoteHas()).toBe(false);
    expect(send(later)).toMatchObject({ ok: true, value: { pushed: true } });
    expect(remoteHead()).toBe(later);
  });

  it("keeps main's newer workflow file when the branch merged it cleanly (Security's case)", () => {
    setup();
    commit(parentPath, { "code.txt": "work\n", ".github/workflows/mine.yml": "mine\n" });
    onMain({ ".github/workflows/ci.yml": "ci 2\n" });
    git(parentPath, "fetch", "-q", remotePath(), "main");
    git(parentPath, "merge", "-q", "--no-edit", "FETCH_HEAD");

    expect(held(push())).toEqual([".github/workflows/mine.yml"]);
    expectFiltered();
    expect(show(BRANCH, "code.txt")).toBe("work");

    mergeIntoMain();
    expect(show("main", ".github/workflows/ci.yml")).toBe("ci 2");
    expect(protectedFiles("main").join()).not.toContain("mine.yml");
    expect(show("main", "code.txt")).toBe("work");
  });

  it("commits the filtered branch as the app, on top of main, and leaves the local branch as it was", () => {
    setup();
    const local = commit(parentPath, { "code.txt": "work\n", ".github/workflows/ci.yml": "ci mine\n" });
    expect(held(push())).toEqual([".github/workflows/ci.yml"]);
    expect(git(remotePath(), "log", "-1", "--format=%an <%ae>|%cn", BRANCH)).toBe("Recursive Factory Bot <recursive-factory-bot@local>|Recursive Factory Bot");
    expect(git(remotePath(), "rev-parse", `${BRANCH}^`)).toBe(remoteHead("main"));
    expect(git(remotePath(), "log", "-1", "--format=%B", BRANCH)).toContain(".github/workflows/ci.yml");
    expect(git(parentPath, "rev-parse", "HEAD")).toBe(local);
    // The checkout does not have the derived commit, so its remote ref is not set to it.
    expect(() => git(parentPath, "rev-parse", "--verify", `refs/remotes/origin/${BRANCH}`)).toThrow();
  });

  const changes: Array<[string, Record<string, string | null>, string[]]> = [
    ["an added workflow", { ".github/workflows/new.yml": "x\n" }, [".github/workflows/new.yml"]],
    ["an edited workflow", { ".github/workflows/ci.yml": "x\n" }, [".github/workflows/ci.yml"]],
    ["a deleted workflow", { ".github/workflows/ci.yml": null }, [".github/workflows/ci.yml"]],
    ["a renamed workflow", { ".github/workflows/ci.yml": null, ".github/workflows/renamed.yml": "ci 1\n" }, [".github/workflows/ci.yml", ".github/workflows/renamed.yml"]],
    ["a composite action", { ".github/actions/x/action.yml": "x\n" }, [".github/actions/x/action.yml"]],
    ["CODEOWNERS in .github", { ".github/CODEOWNERS": "* @x\n" }, [".github/CODEOWNERS"]],
    ["a root CODEOWNERS", { CODEOWNERS: "* @x\n" }, ["CODEOWNERS"]],
    ["a root codeowners in another case", { CodeOwners: "* @x\n" }, ["CodeOwners"]],
    ["docs/CODEOWNERS", { "docs/CODEOWNERS": "* @x\n" }, ["docs/CODEOWNERS"]],
    ["Docs/codeowners", { "Docs/codeowners": "* @x\n" }, ["Docs/codeowners"]],
    [".GitHub/Workflows", { ".GitHub/Workflows/x.yml": "x\n" }, [".GitHub/Workflows/x.yml"]],
    [".github/Workflows", { ".github/Workflows/x.yml": "x\n" }, [".github/Workflows/x.yml"]]
  ];
  it.each(changes)("holds %s", (_name, files, names) => {
    setup();
    commit(parentPath, { "code.txt": "work\n", ...files });
    expect(held(push()).sort()).toEqual([...names].sort());
    expectFiltered();
    expect(show(BRANCH, "code.txt")).toBe("work");
  });

  it.each(["symlink", "file", "submodule"])("holds .github replaced by a %s", (kind) => {
    setup();
    commit(parentPath, { "code.txt": "work\n" });
    rmSync(join(parentPath, ".github"), { recursive: true });
    if (kind === "symlink") symlinkSync("ci", join(parentPath, ".github"));
    if (kind === "file") writeFileSync(join(parentPath, ".github"), "file\n");
    git(parentPath, "add", "-A");
    if (kind === "submodule") git(parentPath, "update-index", "--add", "--cacheinfo", `160000,${remoteHead("main")},.github`);
    git(parentPath, "commit", "-q", "-m", kind);
    expect(held(push())).toContain(".github");
    expectFiltered();
    expect(show(BRANCH, "code.txt")).toBe("work");
  });

  it("does not list a change that was added and later reverted, but still pushes the filtered branch", () => {
    setup();
    commit(parentPath, { ".github/workflows/x.yml": "x\n", "code.txt": "work\n" });
    commit(parentPath, { ".github/workflows/x.yml": null });
    expect(held(push())).toEqual([]);
    expectFiltered();
    // The commit that added the file is not on GitHub.
    expect(git(remotePath(), "log", "--all", "--format=%H", "--", ".github/workflows/x.yml")).toBe("");
  });

  it("holds what a merge commit itself puts into .github", () => {
    setup();
    commit(parentPath, { "code.txt": "work\n" });
    git(parentPath, "checkout", "-q", "-b", "side", "main");
    commit(parentPath, { "side.txt": "side\n" });
    git(parentPath, "checkout", "-q", BRANCH);
    git(parentPath, "merge", "-q", "--no-commit", "--no-ff", "side");
    commit(parentPath, { ".github/workflows/evil.yml": "evil\n" }, "merge");
    expect(held(push())).toEqual([".github/workflows/evil.yml"]);
    expectFiltered();
    expect(show(BRANCH, "side.txt")).toBe("side");
  });

  it("treats a root commit with protected files as a change, and refuses unrelated histories", () => {
    setup();
    git(parentPath, "checkout", "-q", "--orphan", "loose");
    git(parentPath, "commit", "-q", "-m", "root");
    git(parentPath, "branch", "-q", "-f", BRANCH, "loose");
    const result = push();
    expect(result).toMatchObject({ ok: false, errorDescription: expect.stringContaining("no common history") });
    expect(remoteHas()).toBe(false);
  });

  it("accepts a -s ours merge that keeps one parent's version (the stated rule)", () => {
    setup();
    commit(parentPath, { "code.txt": "work\n" });
    onMain({ ".github/workflows/ci.yml": "ci 2\n" });
    git(parentPath, "fetch", "-q", remotePath(), "main");
    git(parentPath, "merge", "-q", "-s", "ours", "--no-edit", "FETCH_HEAD");
    const tip = git(parentPath, "rev-parse", "HEAD");
    expect(held(push())).toEqual([]);
    expect(remoteHead()).toBe(tip);
  });

  it("drops a protected file main removed that the branch still has", () => {
    setup();
    commit(parentPath, { "code.txt": "work\n", ".github/workflows/mine.yml": "mine\n" });
    onMain({ ".github/workflows/other.yml": null });
    held(push());
    expectFiltered();
    expect(protectedFiles(BRANCH).join()).not.toContain("other.yml");
  });

  it("takes main's renaming of a normal file into .github", () => {
    setup({ "script.sh": "echo\n" });
    commit(parentPath, { "code.txt": "work\n", ".github/workflows/mine.yml": "mine\n" });
    onMain({ "script.sh": null, ".github/scripts/script.sh": "echo\n" });
    held(push());
    expectFiltered();
    expect(show(BRANCH, ".github/scripts/script.sh")).toBe("echo");
    expect(git(remotePath(), "ls-tree", "--name-only", BRANCH)).not.toContain("script.sh");
  });

  it("pushes nothing when the branch changed a file main renamed into .github", () => {
    setup({ "script.sh": "echo\n" });
    commit(parentPath, { "script.sh": "echo mine\n", ".github/workflows/mine.yml": "mine\n" });
    onMain({ "script.sh": null, ".github/scripts/script.sh": "echo\n" });
    expect(push()).toMatchObject({ ok: false });
    expect(remoteHas()).toBe(false);
  });

  it("does not follow a rename of a file out of .github", () => {
    setup();
    commit(parentPath, { ".github/workflows/ci.yml": null, "ci-copy.yml": "ci 1\n" });
    onMain({ ".github/workflows/ci.yml": "ci 2\n" });
    held(push());
    expectFiltered();
    expect(show(BRANCH, "ci-copy.yml")).toBe("ci 1");
  });

  it("pushes nothing with several natural merge bases", () => {
    setup();
    const a = commit(parentPath, { "a.txt": "a\n" });
    git(parentPath, "checkout", "-q", "-b", "side", "main");
    const b = commit(parentPath, { "b.txt": "b\n" });
    // Criss-cross: main and the branch each merge the other side's commit.
    git(parentPath, "merge", "-q", "--no-edit", a);
    git(parentPath, "push", "-q", remotePath(), "side:main");
    git(parentPath, "checkout", "-q", BRANCH);
    git(parentPath, "merge", "-q", "--no-edit", b);
    commit(parentPath, { ".github/workflows/x.yml": "x\n" });
    expect(push()).toMatchObject({ ok: false, errorDescription: expect.stringContaining("merge origin/main") });
    expect(remoteHas()).toBe(false);
  });

  it("pushes nothing on a conflict, and updates origin/main so the session can resolve it", () => {
    setup();
    commit(parentPath, { "app.txt": APP.replace("a5", "mine"), ".github/workflows/x.yml": "x\n" });
    const moved = onMain({ "app.txt": APP.replace("a5", "theirs") });
    expect(push()).toMatchObject({ ok: false, errorDescription: expect.stringContaining("squash or rebase") });
    expect(remoteHas()).toBe(false);
    expect(git(parentPath, "rev-parse", "origin/main")).toBe(moved);
  });

  it("pushes nothing when only protected files changed", () => {
    setup();
    commit(parentPath, { ".github/workflows/x.yml": "x\n" });
    const result = push();
    expect(result).toMatchObject({ ok: true, value: { pushed: false, reason: "held_only" } });
    expect(held(result)).toEqual([".github/workflows/x.yml"]);
    expect(remoteHas()).toBe(false);
  });

  it("refuses the parent default-branch push, also the first one to an empty repository", () => {
    setup();
    git(parentPath, "checkout", "-q", "main");
    const before = remoteHead("main");
    write(parentPath, ".github/workflows/x.yml", "x\n");
    const result = commitAndPushParent({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, defaultBranch: "main", message: "bookkeeping" });
    expect(result).toMatchObject({ ok: false, errorDescription: expect.stringContaining("Refusing to push the default branch") });
    expect(remoteHead("main")).toBe(before);

    git(remotePath(), "update-ref", "-d", "refs/heads/main");
    write(parentPath, "note.txt", "note\n");
    expect(commitAndPushParent({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, defaultBranch: "main", message: "first" })).toMatchObject({ ok: false });
    expect(remoteHas("main")).toBe(false);
  });

  it("can push again, fast-forward, and reuses the derived commit when nothing changed", () => {
    setup();
    commit(parentPath, { "code.txt": "work\n", ".github/workflows/x.yml": "x\n" });
    held(push());
    const first = remoteHead();
    held(push());
    expect(remoteHead()).toBe(first);

    commit(parentPath, { "more.txt": "more\n" });
    held(push());
    expectFiltered();
    expect(git(remotePath(), "rev-parse", `${BRANCH}^2`)).toBe(first);
    expect(show(BRANCH, "more.txt")).toBe("more");
  });

  it("filters a branch that was pushed normally before it gained a protected change", () => {
    setup();
    const normal = commit(parentPath, { "code.txt": "work\n" });
    held(push());
    expect(remoteHead()).toBe(normal);
    commit(parentPath, { ".github/workflows/x.yml": "x\n" });
    commit(parentPath, { "more.txt": "more\n" });
    expect(held(push())).toEqual([".github/workflows/x.yml"]);
    expectFiltered();
    expect(git(remotePath(), "rev-parse", `${BRANCH}^2`)).toBe(normal);
  });

  it("pushes nothing over someone else's commits on the review branch", () => {
    setup();
    commit(parentPath, { "code.txt": "work\n", ".github/workflows/x.yml": "x\n" });
    held(push());
    git(seed, "fetch", "-q", remotePath(), BRANCH);
    git(seed, "checkout", "-q", "--detach", "FETCH_HEAD");
    commit(seed, { "theirs.txt": "theirs\n" });
    git(seed, "push", "-q", remotePath(), `HEAD:${BRANCH}`);
    const theirs = remoteHead();
    commit(parentPath, { "more.txt": "more\n" });
    expect(push()).toMatchObject({ ok: false, errorDescription: expect.stringContaining("commits the app did not push") });
    expect(remoteHead()).toBe(theirs);
  });

  it("knows a commit as being on GitHub by the derived copy the app pushed of it, until GitHub's branch is another", () => {
    setup();
    const work = commit(parentPath, { "code.txt": "work\n" });
    const withProtected = commit(parentPath, { ".github/workflows/x.yml": "x\n" });
    held(push());
    const ask = (id: string) => isOnGitHub({ ...connection, projectId: PROJECT, branch: BRANCH, commit: id });
    expect(remoteHead()).not.toBe(work);
    expect(ask(work)).toEqual({ ok: true, value: true });
    // Its workflow file is not in the copy, so GitHub does not have this one.
    expect(ask(withProtected)).toEqual({ ok: true, value: { leftOut: [".github/workflows/x.yml"] } });
    // The copy was pushed to that branch; another one that has it too says nothing about the work.
    git(remotePath(), "update-ref", "refs/heads/rf/another", `refs/heads/${BRANCH}`);
    expect(isOnGitHub({ ...connection, projectId: PROJECT, branch: "rf/another", commit: work })).toEqual({ ok: true, value: false });
    const later = commit(parentPath, { "more.txt": "more\n" });
    expect(ask(later)).toEqual({ ok: true, value: false });
    git(remotePath(), "update-ref", `refs/heads/${BRANCH}`, "refs/heads/main");
    expect(ask(work)).toEqual({ ok: true, value: false });
  });

  it("knows a commit with a protected file as being on GitHub once a person applied that file and the branch was pushed again", () => {
    setup();
    const work = commit(parentPath, { "code.txt": "work\n", ".github/workflows/x.yml": "x\n" });
    held(push());
    const ask = () => isOnGitHub({ ...connection, projectId: PROJECT, branch: BRANCH, commit: work });
    expect(ask()).toEqual({ ok: true, value: { leftOut: [".github/workflows/x.yml"] } });
    onMain({ ".github/workflows/x.yml": "x\n" });
    commit(parentPath, { "more.txt": "more\n" });
    held(push());
    expect(ask()).toEqual({ ok: true, value: true });
  });

  it("takes the filtered path when GitHub holds a derived commit the rewritten branch does not contain", () => {
    setup();
    commit(parentPath, { "code.txt": "work\n", ".github/workflows/x.yml": "x\n" });
    held(push());
    const derived = remoteHead();
    git(parentPath, "reset", "-q", "--hard", "main");
    commit(parentPath, { "other.txt": "clean\n" });
    expect(held(push())).toEqual([]);
    expect(git(remotePath(), "merge-base", derived, remoteHead())).toBe(derived);
    expect(show(BRANCH, "other.txt")).toBe("clean");
  });

  it("refuses a target that is the default branch in any case, malformed, or not a review branch", () => {
    setup();
    commit(parentPath, { "code.txt": "work\n" });
    const context = { projectId: PROJECT, accessToken: TOKEN, hardeningArgs: [], unsafeConfig: () => undefined, makeDirectory: () => ({ status: 0, stdout: "", stderr: "" }), checkout: () => ({ status: 0, stdout: "", stderr: "" }) };
    for (const branch of ["main", "Main", "MAIN", "HEAD", "+rf/x", "rf/x:refs/heads/main", "rf/x.lock", "rf/other"]) {
      const result = pushReviewBranchToGitHub(context, { repository: { owner: "o", name: "r" }, checkoutPath: parentPath, branch, defaultBranch: "main", reviewBranches: branch === "rf/other" ? [BRANCH] : [branch] });
      expect(result, branch).toMatchObject({ ok: false, errorDescription: expect.stringContaining("Refusing to push branch") });
    }
    git(parentPath, "branch", "-q", "rf/other");
    expect(push("rf/other", { fallbackBranch: BRANCH })).toMatchObject({ ok: false });
    expect(push("rf/other", { fallbackBranch: BRANCH, reviewBranches: ["rf/other"] })).toMatchObject({ ok: true });
    expect(recorded.spawns.filter((spawn) => spawn.args.includes("push") && spawn.env.GIT_CONFIG_VALUE_0)).toHaveLength(1);
  });

  it("shows no newline or token from a hostile file name, and no git output in errors", () => {
    setup();
    const token = `ghp_${"A1b2".repeat(9)}`;
    commit(parentPath, { "code.txt": "work\n", [`.github/workflows/evil\nInjected: yes ${token}.yml`]: "x\n" });
    const result = push();
    const names = held(result);
    expect(names).toHaveLength(1);
    const message = git(remotePath(), "log", "-1", "--format=%B", BRANCH);
    for (const text of [JSON.stringify(result), message, ...names]) {
      expect(text).not.toContain(token);
    }
    expect(names[0]).not.toContain("\n");
    expect(message).not.toMatch(/^Injected/m);
    expectFiltered();
  });

  it("ignores replacement refs in the checkout", () => {
    setup();
    const clean = commit(parentPath, { "code.txt": "work\n" });
    const dirty = commit(parentPath, { ".github/workflows/x.yml": "x\n" });
    git(parentPath, "replace", dirty, clean);
    expect(held(push())).toEqual([".github/workflows/x.yml"]);
    expectFiltered();
  });
});

describe.skipIf(process.getuid?.() === 0)("after a person merged a filtered branch", () => {
  const change = (word: string) => APP.replace("a5", word);

  /** Pushes a branch with code and a held file; `integration` routes it through rf/integration with other work first. */
  function firstRound(target: string) {
    setup();
    commit(parentPath, { "app.txt": change("first"), ".github/workflows/x.yml": "x\n" });
    if (target === INTEGRATION) {
      git(parentPath, "checkout", "-q", "-b", INTEGRATION, "main");
      commit(parentPath, { "other-session.txt": "other\n" });
      git(parentPath, "merge", "-q", "--no-ff", "--no-edit", BRANCH);
    }
    expect(held(push(target))).toEqual([".github/workflows/x.yml"]);
  }

  /** New work on the same lines, on the branch or through rf/integration. */
  function secondChange(target: string, word = "second") {
    git(parentPath, "checkout", "-q", BRANCH);
    commit(parentPath, { "app.txt": change(word) });
    if (target === INTEGRATION) {
      git(parentPath, "checkout", "-q", INTEGRATION);
      git(parentPath, "merge", "-q", "--no-ff", "--no-edit", BRANCH);
    }
  }

  it.each([BRANCH, INTEGRATION])("pushes %s again after a merge commit and a hand-applied file", (target) => {
    firstRound(target);
    mergeIntoMain(target);
    onMain({ ".github/workflows/x.yml": "x\n" });
    secondChange(target);
    expect(held(push(target))).toEqual([]);
    expectFiltered(target);
    expect(show(target, "app.txt")).toBe(change("second").trim());
    mergeIntoMain(target);
    expect(show("main", ".github/workflows/x.yml")).toBe("x");
  });

  it("handles a session started from rf/integration with two earlier derived merges", () => {
    firstRound(INTEGRATION);
    mergeIntoMain(INTEGRATION);
    git(parentPath, "checkout", "-q", "-b", "rf/session-s-2", "main");
    commit(parentPath, { "second-session.txt": "one\n", ".github/workflows/y.yml": "y\n" });
    held(push("rf/session-s-2"));
    mergeIntoMain("rf/session-s-2");

    git(parentPath, "checkout", "-q", "-b", "rf/session-s-3", INTEGRATION);
    git(parentPath, "merge", "-q", "--no-edit", "rf/session-s-2");
    commit(parentPath, { "app.txt": change("third"), "second-session.txt": "two\n" });
    expect(held(push("rf/session-s-3")).sort()).toEqual([".github/workflows/x.yml", ".github/workflows/y.yml"]);
    expectFiltered("rf/session-s-3");
    expect(show("rf/session-s-3", "app.txt")).toBe(change("third").trim());
  });

  it.each([BRANCH, INTEGRATION])("refuses %s after a squash merge of the same lines, and the way out works", (target) => {
    firstRound(target);
    mergeIntoMain(target, "squash");
    onMain({ ".github/workflows/x.yml": "x\n" });
    secondChange(target);
    const before = remoteHead(target);
    expect(push(target)).toMatchObject({ ok: false, errorDescription: expect.stringContaining("merge origin/main") });
    expect(remoteHead(target)).toBe(before);

    // The session merges origin/main (which the refused push updated), resolves and pushes again.
    git(parentPath, "checkout", "-q", BRANCH);
    expect(() => git(parentPath, "merge", "--no-edit", "origin/main")).toThrow();
    write(parentPath, "app.txt", change("second"));
    git(parentPath, "add", "-A");
    git(parentPath, "commit", "-q", "-m", "resolved");
    if (target === INTEGRATION) {
      git(parentPath, "checkout", "-q", INTEGRATION);
      git(parentPath, "merge", "-q", "--no-ff", "--no-edit", BRANCH);
    }
    held(push(target));
    expectFiltered(target);
    expect(show(target, "app.txt")).toBe(change("second").trim());
  });
});

describe.skipIf(process.getuid?.() === 0)("after a restart emptied the mirror", () => {
  const change = (word: string) => APP.replace("a5", word);
  /** A deploy: the mirrors are a cache in the container, the database is not. */
  const restart = () => rmSync(join(root, "mirrors-root"), { recursive: true, force: true });

  /** A pushed filtered copy of `target`, then a restart. */
  function pushedAndRestarted(target: string = BRANCH) {
    setup();
    commit(parentPath, { "app.txt": change("first"), ".github/workflows/x.yml": "x\n" });
    if (target === INTEGRATION) {
      git(parentPath, "checkout", "-q", "-b", INTEGRATION, "main");
      git(parentPath, "merge", "-q", "--no-ff", "--no-edit", BRANCH);
    }
    held(push(target));
    const derived = remoteHead(target);
    restart();
    return derived;
  }

  function newWork(target: string = BRANCH) {
    git(parentPath, "checkout", "-q", target);
    commit(parentPath, { "more.txt": "more\n" });
  }

  /** Commits on GitHub's review branch that the app did not push. */
  function someoneElsePushes(message = "theirs", parent?: string) {
    git(seed, "fetch", "-q", remotePath(), BRANCH);
    git(seed, "checkout", "-q", "--detach", "FETCH_HEAD");
    if (parent) git(seed, "reset", "-q", "--hard", parent);
    write(seed, "theirs.txt", "theirs\n");
    git(seed, "add", "-A");
    execFileSync(
      "git",
      ["-c", "user.name=Recursive Factory Bot", "-c", "user.email=recursive-factory-bot@local", "commit", "-q", "-m", message],
      { cwd: seed, stdio: "pipe" }
    );
    git(seed, "push", "-q", "-f", remotePath(), `HEAD:${BRANCH}`);
    return remoteHead();
  }

  it.each([BRANCH, INTEGRATION])("pushes %s again, fast-forward, as a derived copy", (target) => {
    const derived = pushedAndRestarted(target);
    newWork(target);
    expect(held(push(target))).toEqual([".github/workflows/x.yml"]);
    expectFiltered(target);
    expect(git(remotePath(), "rev-parse", `${target}^2`)).toBe(derived);
    expect(show(target, "more.txt")).toBe("more");
  });

  it("pushes a session branch after main merged its derived commit", () => {
    pushedAndRestarted();
    mergeIntoMain();
    onMain({ ".github/workflows/x.yml": "x\n" });
    restart();
    git(parentPath, "checkout", "-q", BRANCH);
    commit(parentPath, { "app.txt": change("second") });
    expect(held(push())).toEqual([]);
    expectFiltered();
    expect(show(BRANCH, "app.txt")).toBe(change("second").trim());
  });

  it("takes the filtered path for a rewritten branch with no protected change", () => {
    const derived = pushedAndRestarted();
    git(parentPath, "reset", "-q", "--hard", "main");
    commit(parentPath, { "other.txt": "clean\n" });
    expect(held(push())).toEqual([]);
    expect(git(remotePath(), "merge-base", derived, remoteHead())).toBe(derived);
    expect(show(BRANCH, "other.txt")).toBe("clean");
  });

  it("fetches only the one review branch before comparing, with the key only for the git user", () => {
    pushedAndRestarted();
    newWork();
    recorded.spawns.length = 0;
    held(push());
    const fetched = recorded.spawns
      .filter((spawn) => spawn.env.GIT_CONFIG_VALUE_0 && spawn.args.includes("fetch"))
      .map((spawn) => spawn.args.at(-1));
    expect(fetched).toEqual(["+refs/heads/main:refs/heads/main", `refs/heads/${BRANCH}`]);

    // The mirror now holds GitHub's tip, so only the default branch is fetched.
    newWork();
    commit(parentPath, { "again.txt": "again\n" });
    recorded.spawns.length = 0;
    held(push());
    expect(recorded.spawns.filter((spawn) => spawn.args.includes("fetch") && spawn.args.includes(`refs/heads/${BRANCH}`))).toEqual([]);
  });

  it("skips an unusable record beside a good one", () => {
    pushedAndRestarted();
    const insert = getDb().prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('git_derived_commit', ?, ?, '', '')");
    insert.run("bad-1", "not json");
    insert.run("bad-2", JSON.stringify({ projectId: PROJECT, repository: "o/r" }));
    insert.run("bad-3", JSON.stringify({ projectId: PROJECT, repository: "o/r", derived: "1".repeat(40), source: "2".repeat(40) }));
    newWork();
    expect(held(push())).toEqual([".github/workflows/x.yml"]);
  });

  it.each([
    ["a filtered", true],
    ["an unfiltered", false]
  ])("refuses a foreign tip on %s push", (_label, filtered) => {
    pushedAndRestarted();
    const theirs = someoneElsePushes();
    if (!filtered) {
      git(parentPath, "reset", "-q", "--hard", "main");
      // Nothing recorded for this project, so the push is not filtered.
      getDb().prepare("DELETE FROM records WHERE type = 'git_derived_commit'").run();
    }
    newWork();
    expect(push()).toMatchObject({
      ok: false,
      errorDescription: expect.stringContaining(filtered ? "commits the app did not push" : "holds commits this branch does not contain")
    });
    expect(remoteHead()).toBe(theirs);
  });

  it("refuses a foreign commit that looks like a derived one", () => {
    const derived = pushedAndRestarted();
    const message = git(remotePath(), "log", "-1", "--format=%B", derived);
    const theirs = someoneElsePushes(message, git(remotePath(), "rev-parse", `${derived}^`));
    newWork();
    expect(push()).toMatchObject({ ok: false, errorDescription: expect.stringContaining("commits the app did not push") });
    expect(remoteHead()).toBe(theirs);
  });

  it.each([
    ["another project", { projectId: "p-other", repository: "o/r" }],
    ["another repository", { projectId: PROJECT, repository: "o/other" }]
  ])("does not count a record of %s", (_label, moved) => {
    const derived = pushedAndRestarted();
    getDb()
      .prepare("UPDATE records SET json = json_set(json, '$.projectId', ?, '$.repository', ?) WHERE type = 'git_derived_commit'")
      .run(moved.projectId, moved.repository);
    newWork();
    expect(push()).toMatchObject({ ok: false, errorDescription: expect.stringContaining("commits the app did not push") });
    expect(remoteHead()).toBe(derived);
  });

  it.each([
    ["a malformed derived id", "$.derived", "refs/heads/main"],
    ["a derived id the mirror cannot find", "$.derived", "1".repeat(40)],
    ["a malformed source id", "$.source", "--all"],
    ["a source id the mirror cannot find", "$.source", "2".repeat(40)]
  ])("skips %s without breaking the push", (_label, field, value) => {
    pushedAndRestarted();
    getDb().prepare("UPDATE records SET json = json_set(json, ?, ?) WHERE type = 'git_derived_commit'").run(field, value);
    newWork();
    const result = push();
    if (field === "$.derived" || value === "--all") {
      // The whole record is unusable, so GitHub's tip is not known to be the app's.
      expect(result).toMatchObject({ ok: false, errorDescription: expect.stringContaining("commits the app did not push") });
    } else {
      expect(result).toMatchObject({ ok: true });
    }
  });

  it("does not take a held file as taken because a record names a source the branch does not contain", () => {
    pushedAndRestarted();
    mergeIntoMain();
    git(parentPath, "checkout", "-q", "-b", "elsewhere", "main");
    const unrelated = commit(parentPath, { "elsewhere.txt": "e\n" });
    getDb().prepare("UPDATE records SET json = json_set(json, '$.source', ?) WHERE type = 'git_derived_commit'").run(unrelated);
    git(parentPath, "checkout", "-q", BRANCH);
    commit(parentPath, { "more.txt": "more\n" });
    expect(held(push())).toEqual([".github/workflows/x.yml"]);
    expectFiltered();
  });
});
