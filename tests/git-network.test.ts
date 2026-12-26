import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseSubmoduleUrl, pushReviewBranchToGitHub, setGitRemoteUrlForTests } from "@/lib/git-network";
import type { GitHubRepository } from "@/lib/git-network";
import {
  addOrSyncSubmodule,
  cloneOrUpdateParentRepository,
  commitAndPushParent,
  fetchRemoteBranch,
  isOnGitHub,
  pushSessionBranch,
  removeSubmoduleAndCommitParent
} from "@/lib/git-runtime";
import { resolveGitNetworkIdentity, runAsGitNetworkUser } from "@/lib/project-user-runtime";
import { makeTempDir, removeTempDirs } from "./temp";

interface Spawn {
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
}

// The setup file already loaded the modules under test: drop them, so they are loaded again with the recorder in place.
const recorded = vi.hoisted(() => {
  vi.resetModules();
  return { spawns: [] as Spawn[], failFetchWith: undefined as string | undefined };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawnSync = ((command: string, args: string[], options: { env?: Spawn["env"]; cwd?: string }) => {
    recorded.spawns.push({ args: [command, ...args], env: { ...options?.env }, cwd: String(options?.cwd ?? "") });
    if (recorded.failFetchWith && args.includes("fetch") && options?.env?.GIT_CONFIG_VALUE_0) {
      return { status: 128, stdout: "", stderr: recorded.failFetchWith };
    }
    return actual.spawnSync(command, args, options as never);
  }) as typeof actual.spawnSync;
  return { ...actual, spawnSync, default: { ...actual, spawnSync } };
});

const TOKEN = "tok-secret-4711";
const ENCODED = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
const PROJECT = "p-git-network-test";

let root: string;
let mirrorRoot: string;
let storagePath: string;
let parentPath: string;

const remotePath = (name: string) => join(root, "remotes", `${name}.git`);
const remoteFor = (repository: GitHubRepository) => remotePath(repository.name);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function write(cwd: string, file: string, content: string) {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), content);
}

/** A "GitHub" repository with one commit, and the working copy that feeds it. */
function createRemote(name: string, files: Record<string, string> = { "README.md": `${name}\n` }, gitlinks: Record<string, string> = {}) {
  git(root, "init", "--bare", "-q", "-b", "main", remotePath(name));
  const work = join(root, "seed", name);
  git(root, "init", "-q", "-b", "main", work);
  for (const [file, content] of Object.entries(files)) write(work, file, content);
  git(work, "add", "-A");
  for (const [path, id] of Object.entries(gitlinks)) git(work, "update-index", "--add", "--cacheinfo", `160000,${id},${path}`);
  git(work, "commit", "-q", "-m", "first");
  git(work, "push", "-q", remotePath(name), "main");
  return work;
}

function advance(name: string, file: string, branch = "main") {
  const work = join(root, "seed", name);
  git(work, "checkout", "-q", "-B", branch);
  write(work, file, `${file}\n`);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", file);
  git(work, "push", "-q", remotePath(name), branch);
  return git(work, "rev-parse", "HEAD");
}

const remoteHead = (name: string, branch: string) => git(remotePath(name), "rev-parse", `refs/heads/${branch}`);
const gitmodules = (entries: Record<string, string>) =>
  Object.entries(entries)
    .map(([path, url]) => `[submodule "${path}"]\n\tpath = ${path}\n\turl = ${url}\n`)
    .join("");

const connection = { githubOrg: "o", githubRepoName: "parent", accessToken: TOKEN, mode: "real" as const };

function clone() {
  return cloneOrUpdateParentRepository({ ...connection, storagePath, projectId: PROJECT, defaultBranch: "main" });
}

function pushSession(extra: { branch?: string } = {}) {
  return pushSessionBranch({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, defaultBranch: "main", fallbackBranch: "rf/session-s-1", ...extra });
}

function commitInCheckout(file: string) {
  write(parentPath, file, `${file}\n`);
  git(parentPath, "add", "-A");
  git(parentPath, "commit", "-q", "-m", file);
  return git(parentPath, "rev-parse", "HEAD");
}

const addSubmodule = (name: string) =>
  addOrSyncSubmodule({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, submodulePath: name, githubRepoName: name });

const isGitUser = (spawn: Spawn) => spawn.env.HOME === join(mirrorRoot, "home");
const gitUserCommands = () => recorded.spawns.filter(isGitUser).map((spawn) => spawn.args.join(" "));

beforeEach(() => {
  root = makeTempDir("rf-net-");
  mirrorRoot = join(root, "mirrors-root");
  storagePath = join(root, "code");
  parentPath = join(storagePath, PROJECT, "repo");
  vi.stubEnv("RF_GIT_MIRROR_ROOT", mirrorRoot);
  vi.stubEnv("RF_STRICT_PROJECT_USERS", "0");
  vi.stubEnv("SESSION_SECRET", "app-only");
  mkdirSync(join(root, "remotes"));
  setGitRemoteUrlForTests(remoteFor);
  recorded.spawns.length = 0;
  recorded.failFetchWith = undefined;
});

afterEach(() => {
  // Whatever a test did: the key was in no argument and in no project process's environment, and nothing was left over.
  for (const spawn of recorded.spawns) {
    for (const secret of [TOKEN, ENCODED]) {
      expect(spawn.args.join("\0")).not.toContain(secret);
      const env = { ...spawn.env };
      if (isGitUser(spawn)) delete env.GIT_CONFIG_VALUE_0;
      expect(JSON.stringify(env)).not.toContain(secret);
    }
    if (isGitUser(spawn)) {
      expect(spawn.cwd.startsWith(mirrorRoot)).toBe(true);
      expect(spawn.args.join(" ")).not.toContain(storagePath);
      expect(spawn.env.SESSION_SECRET).toBeUndefined();
      expect(spawn.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      if (spawn.env.GIT_CONFIG_VALUE_0) {
        expect(["fetch", "push", "ls-remote"].some((command) => spawn.args.includes(command))).toBe(true);
      }
    }
  }
  const exchange = join(mirrorRoot, "exchange");
  if (existsSync(exchange)) expect(readdirSync(exchange)).toEqual([]);
  setGitRemoteUrlForTests(undefined);
  vi.unstubAllEnvs();
  // This file's own copy of the temp helper (modules were reset), which the setup file cannot reach.
  removeTempDirs();
});

// Real git against local repositories (no network). As root the project user could not read the temp dir.
describe.skipIf(process.getuid?.() === 0)("authenticated git through the git user", () => {
  it("clones and refreshes a checkout whose origin holds no credential", () => {
    createRemote("parent");
    git(join(root, "seed", "parent"), "tag", "-a", "v1", "-m", "v1");
    git(join(root, "seed", "parent"), "push", "-q", remotePath("parent"), "v1");

    expect(clone()).toMatchObject({ ok: true });
    expect(readFileSync(join(parentPath, "README.md"), "utf8")).toBe("parent\n");
    expect(git(parentPath, "remote", "get-url", "origin")).toBe("https://github.com/o/parent.git");
    expect(git(parentPath, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
    expect(git(parentPath, "rev-parse", "v1")).toBe(git(join(root, "seed", "parent"), "rev-parse", "v1"));
    expect(readFileSync(join(parentPath, ".git", "config"), "utf8")).not.toContain("extraheader");

    const next = advance("parent", "second.txt");
    expect(clone()).toMatchObject({ ok: true });
    expect(git(parentPath, "rev-parse", "HEAD")).toBe(next);
    // Nothing new: no bundle is needed and it still succeeds.
    recorded.spawns.length = 0;
    expect(clone()).toMatchObject({ ok: true });
    expect(gitUserCommands().some((command) => command.includes("bundle create"))).toBe(false);
    expect(recorded.spawns.some((spawn) => isGitUser(spawn) && spawn.env.GIT_CONFIG_VALUE_0 === `AUTHORIZATION: basic ${ENCODED}`)).toBe(true);
  });

  it("serves a checkout from the mirror only after this operation's GitHub fetch succeeded", () => {
    createRemote("parent");
    clone();
    const first = advance("parent", "one.txt", "feature");
    const fetch = () => fetchRemoteBranch({ ...connection, projectId: PROJECT, cwd: parentPath, branch: "feature" });
    expect(fetch()).toMatchObject({ ok: true });
    expect(git(parentPath, "rev-parse", "origin/feature")).toBe(first);

    const second = advance("parent", "two.txt", "feature");
    expect(fetch()).toMatchObject({ ok: true });
    git(parentPath, "update-ref", "refs/remotes/origin/feature", first);

    // The mirror holds the newer commit, but a key GitHub refuses gets nothing from it.
    recorded.failFetchWith = "remote: Repository not found.";
    recorded.spawns.length = 0;
    expect(fetch()).toMatchObject({ ok: false });
    expect(git(parentPath, "rev-parse", "origin/feature")).toBe(first);
    expect(second).not.toBe(first);
    expect(gitUserCommands().some((command) => command.includes("bundle"))).toBe(false);
  });

  it("says that a branch holds a commit only from what GitHub has now, whatever the checkout says", () => {
    createRemote("parent");
    clone();
    const there = advance("parent", "one.txt", "rf/integration");
    const ask = (commit: string, branch = "rf/integration") => isOnGitHub({ ...connection, projectId: PROJECT, branch, commit });
    expect(ask(there)).toEqual({ ok: true, value: true });
    const first = git(parentPath, "rev-parse", "main");
    expect(ask(first)).toEqual({ ok: true, value: true });

    // An agent's merge in the checkout, with the refs a push would have left.
    git(parentPath, "checkout", "-q", "-b", "rf/integration");
    const own = commitInCheckout("own.txt");
    git(parentPath, "update-ref", "refs/remotes/origin/rf/integration", own);
    expect(ask(own)).toEqual({ ok: true, value: false });
    // Pushed on another branch: the mirror has the commit then, and the branch still does not hold it.
    expect(pushSession({ branch: "rf/integration" })).toBeDefined();
    git(parentPath, "checkout", "-q", "-b", "rf/session-s-1");
    pushSession();
    expect(ask(own)).toEqual({ ok: true, value: false });

    expect(ask(there, "rf/none")).toMatchObject({ ok: false });
    expect(ask("--all")).toMatchObject({ ok: false });
    recorded.failFetchWith = "remote: Repository not found.";
    expect(ask(there)).toMatchObject({ ok: false });
  });

  it("creates no checkout when the fetch for a clone fails, and redacts the key from the error", () => {
    createRemote("parent");
    recorded.failFetchWith = `fatal: bad header ${ENCODED} for ${TOKEN}`;
    const result = clone();
    expect(result).toMatchObject({ ok: false, errorDescription: "fatal: bad header [REDACTED] for [REDACTED]" });
    expect(existsSync(parentPath)).toBe(false);
  });

  it("pushes a session branch after verifying the bundle, and never forces", () => {
    createRemote("parent");
    clone();
    git(parentPath, "checkout", "-q", "-b", "rf/session-s-1");
    const work = commitInCheckout("work.txt");
    recorded.spawns.length = 0;

    expect(pushSession()).toEqual({ ok: true, value: { pushed: true, branch: "rf/session-s-1", commits: 1 } });
    expect(remoteHead("parent", "rf/session-s-1")).toBe(work);
    expect(git(parentPath, "rev-parse", "origin/rf/session-s-1")).toBe(work);

    const commands = gitUserCommands();
    const verify = commands.findIndex((command) => command.includes("bundle verify"));
    const receive = commands.findIndex((command) => command.includes("transfer.fsckObjects=1 fetch"));
    expect(verify).toBeGreaterThan(-1);
    expect(receive).toBeGreaterThan(verify);
    const push = commands.find((command) => / push /.test(command))!;
    expect(push).toMatch(/push --no-verify --no-follow-tags \S+ refs\/rf-push\/rf\/session-s-1:refs\/heads\/rf\/session-s-1$/);
    expect(push).toContain("core.hooksPath=/dev/null");

    // The branch on GitHub moved on: the push is rejected, not forced over it.
    const theirs = advance("parent", "theirs.txt", "rf/other");
    git(remotePath("parent"), "update-ref", "refs/heads/rf/session-s-1", theirs);
    commitInCheckout("more.txt");
    expect(pushSession()).toMatchObject({ ok: false, error: "git_failure" });
    expect(remoteHead("parent", "rf/session-s-1")).toBe(theirs);
  });

  it("refuses the default branch and odd refspecs on the review path", () => {
    createRemote("parent");
    clone();
    const before = remoteHead("parent", "main");
    commitInCheckout("on-main.txt");
    recorded.spawns.length = 0;

    expect(pushSession({ branch: "main" })).toMatchObject({ ok: false });
    const context = { projectId: PROJECT, accessToken: TOKEN, hardeningArgs: [], unsafeConfig: () => undefined, makeDirectory: () => ({ status: 0, stdout: "", stderr: "" }), checkout: () => ({ status: 0, stdout: "", stderr: "" }) };
    for (const branch of ["main", "HEAD", "+rf/x", "rf/x:refs/heads/main", "--force", "--mirror"]) {
      expect(pushReviewBranchToGitHub(context, { repository: { owner: "o", name: "parent" }, checkoutPath: parentPath, branch, defaultBranch: "main", reviewBranches: [branch] }), branch).toMatchObject({ ok: false, errorDescription: `Refusing to push branch "${branch}".` });
    }
    expect(gitUserCommands().some((command) => / push /.test(command))).toBe(false);
    expect(remoteHead("parent", "main")).toBe(before);
  });

  it("adds a submodule with a nested one, then pushes the parent", () => {
    createRemote("parent");
    createRemote("nested", { "deep.txt": "deep\n" });
    const recordedCommit = remoteHead("nested", "main");
    advance("nested", "later.txt");
    createRemote("service", { "service.txt": "service\n", ".gitmodules": gitmodules({ "libs/nested": "../nested.git" }) }, { "libs/nested": recordedCommit });
    clone();

    expect(addSubmodule("service")).toMatchObject({ ok: true, value: { repoUrl: "https://github.com/o/service.git" } });
    const service = join(parentPath, "service");
    expect(readFileSync(join(service, "service.txt"), "utf8")).toBe("service\n");
    expect(git(join(service, "libs", "nested"), "rev-parse", "HEAD")).toBe(recordedCommit);
    expect(git(service, "remote", "get-url", "origin")).toBe("https://github.com/o/service.git");
    expect(git(join(service, "libs", "nested"), "remote", "get-url", "origin")).toBe("https://github.com/o/nested.git");
    expect(readFileSync(join(parentPath, ".gitmodules"), "utf8")).toContain("url = https://github.com/o/service.git");
    // Running it again on the existing submodule changes nothing.
    expect(addSubmodule("service")).toMatchObject({ ok: true });

    const pushed = commitAndPushParent({ ...connection, githubRepoName: "parent", projectId: PROJECT, parentRepositoryPath: parentPath, defaultBranch: "main", message: "add service" });
    expect(pushed).toEqual({ ok: true, value: { committed: true } });
    expect(remoteHead("parent", "main")).toBe(git(parentPath, "rev-parse", "HEAD"));
    expect(git(remotePath("parent"), "ls-tree", "--name-only", "main")).toContain("service");

    // Removed and added again: the git directory left under modules/ is reused.
    const removed = removeSubmoduleAndCommitParent({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, submodulePath: "service", repositoryName: "service", defaultBranch: "main" });
    expect(removed).toMatchObject({ ok: true });
    expect(git(remotePath("parent"), "ls-tree", "--name-only", "main")).not.toContain("service");
    expect(addSubmodule("service")).toMatchObject({ ok: true });
    expect(readFileSync(join(service, "service.txt"), "utf8")).toBe("service\n");
  });

  it("takes the parent push's destination from the app, not from the checkout's origin", () => {
    createRemote("parent");
    createRemote("elsewhere");
    const untouched = remoteHead("elsewhere", "main");
    clone();
    git(parentPath, "remote", "set-url", "origin", "https://github.com/o/elsewhere.git");
    write(parentPath, "note.txt", "note\n");
    expect(commitAndPushParent({ ...connection, projectId: PROJECT, parentRepositoryPath: parentPath, defaultBranch: "main", message: "note" })).toMatchObject({ ok: true });
    expect(git(remotePath("parent"), "ls-tree", "--name-only", "main")).toContain("note.txt");
    expect(remoteHead("elsewhere", "main")).toBe(untouched);
  });

  it("rejects a nested submodule address that is not a github.com repository", () => {
    createRemote("parent");
    createRemote("nested");
    createRemote(
      "service",
      { ".gitmodules": gitmodules({ nested: "https://evil.example/o/nested.git" }) },
      { nested: remoteHead("nested", "main") }
    );
    clone();
    expect(addSubmodule("service")).toMatchObject({ ok: false, errorDescription: expect.stringContaining('Refusing the address of submodule "nested"') });
    expect(recorded.spawns.some((spawn) => spawn.args.join(" ").includes("evil.example"))).toBe(false);
  });

  it("refuses a checkout whose config reroutes traffic before the key is used", () => {
    createRemote("parent");
    clone();
    git(parentPath, "config", "http.proxy", "http://127.0.0.1:9");
    recorded.spawns.length = 0;
    const result = fetchRemoteBranch({ ...connection, projectId: PROJECT, cwd: parentPath, branch: "main" });
    expect(result).toMatchObject({ ok: false, errorDescription: expect.stringContaining("http.proxy") });
    expect(recorded.spawns.some((spawn) => spawn.env.GIT_CONFIG_VALUE_0)).toBe(false);
  });

  it("fails in strict mode without root instead of running as the project user", () => {
    createRemote("parent");
    vi.stubEnv("RF_STRICT_PROJECT_USERS", "1");
    expect(clone()).toMatchObject({ ok: false, errorDescription: expect.stringContaining("requires root") });
    expect(recorded.spawns.some((spawn) => spawn.env.GIT_CONFIG_VALUE_0 || spawn.args.includes("fetch"))).toBe(false);
    expect(() => runAsGitNetworkUser({ args: ["version"], cwd: root, home: root })).toThrow(/requires root/);
  });
});

describe("git user identity and submodule addresses", () => {
  it("rejects a uid that is root or inside the project range", () => {
    for (const uid of ["0", "20000", "59999", "-1", "abc"]) {
      vi.stubEnv("RF_GIT_UID", uid);
      expect(() => resolveGitNetworkIdentity()).toThrow(/RF_GIT_UID/);
    }
    vi.stubEnv("RF_GIT_UID", "19000");
    expect(() => resolveGitNetworkIdentity()).not.toThrow();
  });

  it("accepts only github.com owner/repository", () => {
    const base = { owner: "o", name: "service" };
    expect(parseSubmoduleUrl("https://github.com/a/b.git", base)).toEqual({ owner: "a", name: "b" });
    expect(parseSubmoduleUrl("https://github.com/a/b", base)).toEqual({ owner: "a", name: "b" });
    expect(parseSubmoduleUrl("../lib.git", base)).toEqual({ owner: "o", name: "lib" });
    for (const url of [
      "http://github.com/a/b.git",
      "https://github.com.evil.example/a/b.git",
      "https://user@github.com/a/b.git",
      "https://github.com:444/a/b.git",
      "git@github.com:a/b.git",
      "ssh://git@github.com/a/b.git",
      "file:///etc",
      "/srv/other",
      "ext::sh -c id",
      "https://github.com/a/b/c",
      "https://github.com/a/..",
      "https://github.com/a/b?x=1",
      "./inside",
      "../../../x.git"
    ]) {
      expect(parseSubmoduleUrl(url, base), url).toBeUndefined();
    }
  });
});
