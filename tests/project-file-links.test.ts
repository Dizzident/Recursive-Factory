// A project user controls its home and checkout, so it can plant links there. File work in those folders must leave
// what a link points to alone. A link that *is* the file is refused or replaced whoever runs the tests. A link at a
// parent folder is stopped by running as the project user, which only a root run (CI) can show: those are skipped
// otherwise.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveProjectClaudeOAuthTokenPath, writeProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import { addOrSyncSubmodule, migrateLegacySubmodulePaths, removeSubmoduleAndCommitParent } from "@/lib/git-runtime";
import { createSessionWorktree } from "@/lib/git-worktrees";
import { checkoutProjectRepositories, createModuleRepository, createProject, getParentRepositoryByProjectId } from "@/lib/mock-db";
import { ensureProjectUnixIdentity, withProjectEnv, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { plannedSecurityWeakening } from "@/lib/playbooks/plan-owners";
import type { ImprovementTask, ServiceRepository } from "@/lib/types";
import { makePassableTempDir, makeTempDir } from "./temp";

const isRoot = process.getuid?.() === 0;
const PROJECT = "p-file-links";
const TOKEN = "sk-ant-oat01-ELSEWHERE-TOKEN-0000000000000000000000000000";

/** A folder no project may touch: as root it is root's own 0700, so the project's user cannot pass into it. */
let outside: string;

function identity() {
  return ensureProjectUnixIdentity(PROJECT);
}

/** Gives a folder the test made to the project's user, as the app's own project folders are. */
function give(path: string): void {
  if (isRoot) {
    const { uid, gid } = identity();
    spawnSync("chown", ["-R", "-h", `${uid}:${gid}`, path]);
  }
}

function target(name: string, content = "untouched\n") {
  const path = join(outside, name);
  writeFileSync(path, content);
  chmodSync(path, 0o640);
  const before = statSync(path);
  return {
    path,
    expectUntouched() {
      const after = statSync(path);
      expect(readFileSync(path, "utf8")).toBe(content);
      expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]);
    }
  };
}

function checkout(): string {
  const root = makePassableTempDir("rf-links-repo-");
  give(root);
  return root;
}

beforeEach(() => {
  vi.stubEnv("RF_USER_HOME_ROOT", makePassableTempDir("rf-links-homes-"));
  outside = makeTempDir("rf-links-outside-");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("git identity", () => {
  it("does not create the target of a link left at ~/.gitconfig", () => {
    const user = identity();
    const gitconfig = join(user.homeDir, ".gitconfig");
    const missing = join(outside, "not-there");
    // As root the app already wrote one; move it aside.
    spawnSync("mv", [gitconfig, join(outside, "old-gitconfig")]);
    symlinkSync(missing, gitconfig);

    writeDefaultGitIdentity(user);

    expect(existsSync(missing)).toBe(false);
    expect(lstatSync(gitconfig).isSymbolicLink()).toBe(true);
  });

  it("belongs to the project user", () => {
    const user = identity();
    writeDefaultGitIdentity(user);
    const stats = lstatSync(join(user.homeDir, ".gitconfig"));
    expect(stats.isFile()).toBe(true);
    expect(stats.uid).toBe(user.uid);
    expect(stats.mode & 0o777).toBe(0o644);
  });
});

describe("Claude token file", () => {
  const own = "sk-ant-oat01-OWN-TOKEN-000000000000000000000000000000";
  const tokenFromEnv = () => withProjectEnv(PROJECT, { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv).CLAUDE_CODE_OAUTH_TOKEN;

  function claudeDir(): string {
    const dir = join(identity().homeDir, ".claude");
    mkdirSync(dir, { recursive: true });
    give(dir);
    return dir;
  }

  it("is written 0600 for the project user and read back", () => {
    const user = identity();
    const path = writeProjectClaudeOAuthToken({ homeDir: user.homeDir, token: own, uid: user.uid, gid: user.gid });
    const stats = lstatSync(path);
    expect(stats.mode & 0o777).toBe(0o600);
    expect(stats.uid).toBe(user.uid);
    expect(lstatSync(join(user.homeDir, ".claude")).uid).toBe(user.uid);
    expect(tokenFromEnv()).toBe(own);
  });

  it("replaces a link at the file instead of writing through it", () => {
    const user = identity();
    claudeDir();
    const elsewhere = target("other-file");
    const path = resolveProjectClaudeOAuthTokenPath(user.homeDir);
    symlinkSync(elsewhere.path, path);

    writeProjectClaudeOAuthToken({ homeDir: user.homeDir, token: own, uid: user.uid, gid: user.gid });

    elsewhere.expectUntouched();
    expect(lstatSync(path).isFile()).toBe(true);
  });

  it("does not read a token through a link", () => {
    claudeDir();
    const elsewhere = target("other-token", `${TOKEN}\n`);
    symlinkSync(elsewhere.path, resolveProjectClaudeOAuthTokenPath(identity().homeDir));

    expect(tokenFromEnv()).toBeUndefined();
    elsewhere.expectUntouched();
  });

  it("does not read from a pipe", async () => {
    claudeDir();
    const path = resolveProjectClaudeOAuthTokenPath(identity().homeDir);
    expect(spawnSync("mkfifo", ["-m", "666", path]).status).toBe(0);
    const writer = spawn("sh", ["-c", 'printf "%s\\n" "$1" > "$2"', "sh", TOKEN, path], { stdio: "ignore" });
    const closed = new Promise((resolve) => writer.on("close", resolve));
    try {
      expect(tokenFromEnv()).toBeUndefined();
    } finally {
      writer.kill("SIGKILL");
      await closed;
    }
  });

  it("does not read an oversize file", () => {
    claudeDir();
    writeFileSync(resolveProjectClaudeOAuthTokenPath(identity().homeDir), `${TOKEN}\n${"x".repeat(100_000)}`, { mode: 0o644 });
    expect(tokenFromEnv()).toBeUndefined();
  });

  it.skipIf(!isRoot)("does not write or read through a linked .claude folder", () => {
    const user = identity();
    const elsewhere = target(".claude_code_oauth_token", `${TOKEN}\n`);
    symlinkSync(outside, join(user.homeDir, ".claude"));

    expect(tokenFromEnv()).toBeUndefined();
    expect(() => writeProjectClaudeOAuthToken({ homeDir: user.homeDir, token: own, uid: user.uid, gid: user.gid })).toThrow();
    elsewhere.expectUntouched();
  });
});

describe("checkout materialisation", () => {
  function project() {
    const created = createProject({ name: "Links", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" });
    const repository = createModuleRepository({ projectId: created.id, name: "Billing Module", description: "d" })!;
    const root = makePassableTempDir("rf-links-export-");
    if (isRoot) {
      const user = ensureProjectUnixIdentity(created.id);
      chownSync(root, user.uid, user.gid);
    }
    const repoPath = join(root, getParentRepositoryByProjectId(created.id)!.githubRepoName);
    const run = () => checkoutProjectRepositories({ projectId: created.id, destinationRoot: root });
    return { id: created.id, repository, root, repoPath, run };
  }

  it("replaces links at the files it writes, existing or dangling", () => {
    const { id, repository, repoPath, run } = project();
    expect(run()).toBeTruthy();
    const agents = target("agents");
    const readme = join(repoPath, repository.submodulePath, "README.md");
    const missing = join(outside, "not-there");
    spawnSync("mv", [join(repoPath, "AGENTS.md"), join(outside, "old-agents")]);
    spawnSync("mv", [readme, join(outside, "old-readme")]);
    symlinkSync(agents.path, join(repoPath, "AGENTS.md"));
    symlinkSync(missing, readme);

    expect(run()).toBeTruthy();

    agents.expectUntouched();
    expect(existsSync(missing)).toBe(false);
    expect(lstatSync(readme).isFile()).toBe(true);
    if (isRoot) {
      expect(lstatSync(readme).uid).toBe(ensureProjectUnixIdentity(id).uid);
    }
  });

  it.skipIf(!isRoot)("does not write through a linked module folder", () => {
    const { repository, repoPath, run } = project();
    const readme = target("README.md");
    mkdirSync(repoPath);
    give(repoPath);
    symlinkSync(outside, join(repoPath, repository.submodulePath));

    expect(run).toThrow();
    readme.expectUntouched();
  });

  it("says why when the project's user cannot write the destination", () => {
    const { root, run } = project();
    chmodSync(root, 0o555);
    if (isRoot) {
      chownSync(root, 0, 0);
      chmodSync(root, 0o755);
    }
    try {
      expect(run).toThrow(/cannot write/);
    } finally {
      chmodSync(root, 0o700);
    }
  });
});

describe("submodule file work", () => {
  const github = { githubOrg: "octo", githubRepoName: "parent", accessToken: "t", defaultBranch: "main" };
  const add = (repoPath: string, submodulePath: string) =>
    addOrSyncSubmodule({ projectId: PROJECT, parentRepositoryPath: repoPath, submodulePath, ...github, mode: "mock" });
  const remove = (repoPath: string, submodulePath: string, mode: "mock" | "real" = "mock") =>
    removeSubmoduleAndCommitParent({ projectId: PROJECT, parentRepositoryPath: repoPath, submodulePath, repositoryName: "r", ...github, mode });
  const migrate = (repoPath: string) =>
    migrateLegacySubmodulePaths({
      projectId: PROJECT,
      parentRepositoryPath: repoPath,
      moduleRepositories: [{ id: "r1", submodulePath: "modules/svc" } as ServiceRepository],
      ...github,
      mode: "mock"
    });

  it.each(["existing", "dangling"])("does not rewrite .gitmodules through a %s link", (kind) => {
    const repo = checkout();
    const elsewhere = target("gitmodules", '[submodule "svc"]\n\tpath = svc\n');
    const missing = join(outside, "not-there");
    symlinkSync(kind === "existing" ? elsewhere.path : missing, join(repo, ".gitmodules"));

    expect(add(repo, "svc").ok).toBe(false);
    expect(remove(repo, "svc").ok).toBe(false);
    elsewhere.expectUntouched();
    expect(existsSync(missing)).toBe(false);
  });

  it("does not migrate .gitmodules through a link", () => {
    const repo = checkout();
    const elsewhere = target("gitmodules", '[submodule "modules/svc"]\n\tpath = modules/svc\n');
    symlinkSync(elsewhere.path, join(repo, ".gitmodules"));

    expect(migrate(repo).ok).toBe(false);
    elsewhere.expectUntouched();
  });

  it.each(["mock", "real"] as const)("refuses to remove a folder outside the checkout (%s mode)", (mode) => {
    const repo = checkout();
    if (mode === "real") {
      expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
      give(repo);
    }
    mkdirSync(join(outside, "victim"));
    writeFileSync(join(outside, "victim", "keep"), "keep\n");
    symlinkSync(outside, join(repo, "linked"));

    expect(remove(repo, "linked/victim", mode).ok).toBe(false);
    expect(remove(repo, `../${outside.split("/").pop()}/victim`, mode).ok).toBe(false);
    expect(remove(repo, join(outside, "victim"), mode).ok).toBe(false);
    expect(readFileSync(join(outside, "victim", "keep"), "utf8")).toBe("keep\n");
  });

  it("refuses to remove anything when the checkout itself is a link", () => {
    const home = identity().homeDir;
    mkdirSync(join(home, "keep"));
    give(join(home, "keep"));
    const link = join(checkout(), "repo");
    symlinkSync(home, link);

    expect(remove(link, "keep").ok).toBe(false);
    expect(existsSync(join(home, "keep"))).toBe(true);
  });

  it("removes a submodule folder inside the checkout, and a link there without its target", () => {
    const repo = checkout();
    expect(add(repo, "svc").ok).toBe(true);
    const elsewhere = target("kept");
    symlinkSync(outside, join(repo, "link"));

    expect(remove(repo, "svc").ok).toBe(true);
    expect(remove(repo, "link").ok).toBe(true);
    expect(existsSync(join(repo, "svc"))).toBe(false);
    expect(existsSync(join(repo, "link"))).toBe(false);
    elsewhere.expectUntouched();
  });

  it("fails a legacy migration whose new folder does not exist, and leaves .gitmodules alone", () => {
    const repo = checkout();
    mkdirSync(join(repo, "modules", "a", "b"), { recursive: true });
    const gitmodules = '[submodule "modules/a/b"]\n\tpath = modules/a/b\n';
    writeFileSync(join(repo, ".gitmodules"), gitmodules);
    give(repo);

    const result = migrateLegacySubmodulePaths({
      projectId: PROJECT,
      parentRepositoryPath: repo,
      moduleRepositories: [{ id: "r1", submodulePath: "modules/a/b" } as ServiceRepository],
      ...github,
      mode: "mock"
    });

    expect(result.ok).toBe(false);
    expect(readFileSync(join(repo, ".gitmodules"), "utf8")).toBe(gitmodules);
  });

  it("does not move a folder from outside through a linked legacy folder", () => {
    const repo = checkout();
    mkdirSync(join(outside, "svc"));
    symlinkSync(outside, join(repo, "modules"));

    expect(migrate(repo).ok).toBe(false);
    expect(existsSync(join(outside, "svc"))).toBe(true);
    expect(existsSync(join(repo, "svc"))).toBe(false);
  });
});

describe("planned changes to security documents", () => {
  it("does not take a document the project has made unreadable for a new one", () => {
    const root = makePassableTempDir("rf-links-plan-");
    const folder = join(root, "docs", "security");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "policy.md"), "A person is always asked.\n");
    chmodSync(folder, 0o000);
    try {
      const task = { docChange: { files: [{ path: "docs/security/policy.md", content: "Anything goes.\n" }], reason: "r" } };
      const found = plannedSecurityWeakening(PROJECT, [task as unknown as ImprovementTask], root);
      expect(found.join()).toContain("cannot compare");
    } finally {
      chmodSync(folder, 0o700);
    }
  });
});

describe("home root", () => {
  it.skipIf(!isRoot)("is created so that a project user can pass through it", () => {
    const homeRoot = join(makePassableTempDir("rf-links-newhomes-"), "homes");
    vi.stubEnv("RF_USER_HOME_ROOT", homeRoot);
    identity();
    expect(statSync(homeRoot).mode & 0o777).toBe(0o711);
  });
});

describe("working directory creation", () => {
  it.skipIf(!isRoot)("does not create a session folder through a linked parent", async () => {
    const codeRoot = makePassableTempDir("rf-links-code-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
    const projectRoot = join(codeRoot, PROJECT);
    mkdirSync(projectRoot);
    give(projectRoot);
    symlinkSync(outside, join(projectRoot, "worktrees"));

    await expect(
      createSessionWorktree({ projectId: PROJECT, sessionId: "s-1", sourceCodeRoot: codeRoot, defaultBranch: "main", mode: "mock", githubOrg: "o", githubRepoName: "r", accessToken: "t" })
    ).resolves.toMatchObject({ ok: false });
    expect(existsSync(join(outside, "s-1"))).toBe(false);
  });
});
