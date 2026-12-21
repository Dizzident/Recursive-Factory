import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { applyProjectOwnership, enforceProjectPath, runAsProjectUser } from "@/lib/project-user-runtime";
import type { ServiceRepository } from "@/lib/types";

export type GitRuntimeMode = "real" | "mock";

export interface RuntimePaths {
  storagePath: string;
  projectRootPath: string;
  parentRepositoryPath: string;
}

export interface RuntimeResult<T> {
  ok: true;
  value: T;
}

export interface RuntimeFailure {
  ok: false;
  error: "storage_failure" | "git_failure";
  errorDescription: string;
}

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function resolveMode(mode?: GitRuntimeMode): GitRuntimeMode {
  if (mode) {
    return mode;
  }
  return isTestRuntime() ? "mock" : "real";
}

function sanitizedRepoUrl(githubOrg: string, githubRepoName: string): string {
  return `https://github.com/${githubOrg}/${githubRepoName}.git`;
}

function authHeaderValue(accessToken: string): string {
  return Buffer.from(`x-access-token:${accessToken}`).toString("base64");
}

function sanitizeText(input: string, accessToken: string): string {
  return accessToken ? input.replaceAll(accessToken, "[REDACTED]") : input;
}

/*
 * Checkouts are written by agents running as the project user, so their .git/config and hooks are untrusted.
 * Git exports `-c` settings (including the auth header) to every program it launches, so:
 *  - only network commands get the GitHub token; local ones (checkout, merge, commit…) run without it;
 *  - every command runs with hooks, fsmonitor, credential helpers and askpass disabled, https only;
 *  - before an authenticated command the repo config is checked for settings that run programs or
 *    reroute/downgrade traffic (proxies, sslVerify, url rewrites, filters, includes…) and refused if present.
 */
const HARDENING_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "credential.helper=",
  "-c",
  "core.askPass=/bin/false",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "protocol.file.allow=user"
];

const UNSAFE_CONFIG_KEY = new RegExp(
  [
    "^http\\.",
    "^url\\.",
    "^credential\\.",
    "^include\\.",
    "^includeif\\.",
    "^filter\\.",
    "^merge\\..*\\.driver$",
    "^diff\\..*\\.(command|textconv)$",
    "^uploadpack\\.",
    "^protocol\\.",
    "^core\\.(askpass|fsmonitor|hookspath|sshcommand|gitproxy|pager|editor)$",
    // Per-worktree config (config.worktree) is not listed by `config --local`: an agent could hide a proxy there.
    "^extensions\\.worktreeconfig$",
    "^remote\\..*\\.(pushurl|proxy|receivepack|uploadpack|vcs|mirror)$",
    "^submodule\\..*\\.update$"
  ].join("|"),
  "i"
);

/** Config keys in a checkout that make authenticated git commands unsafe to run there. */
export function findUnsafeGitConfigKeys(configList: string): string[] {
  return configList
    .split("\n")
    .map((line) => line.split("=")[0]?.trim() ?? "")
    .filter((key) => key && UNSAFE_CONFIG_KEY.test(key));
}

const NETWORK_COMMANDS = new Set(["clone", "fetch", "push", "ls-remote"]);

function needsAuthentication(args: string[]): boolean {
  return NETWORK_COMMANDS.has(args[0]) || (args[0] === "submodule" && (args[1] === "add" || args[1] === "update"));
}

/** One hardened git command as the project user (hooks, fsmonitor, askpass off; the token only for network commands). */
export function runGit(input: {
  projectId: string;
  cwd: string;
  args: string[];
  accessToken?: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<{ stdout: string; stderr: string }> | RuntimeFailure {
  return runGitCommand({ ...input, accessToken: input.accessToken ?? "" });
}

export function resolveGitMode(mode?: GitRuntimeMode): GitRuntimeMode {
  return resolveMode(mode);
}

export const SAFE_BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._\/-]{1,200}(?<![./])$/;

export function githubRepoUrl(githubOrg: string, githubRepoName: string): string {
  return sanitizedRepoUrl(githubOrg, githubRepoName);
}

function runGitCommand(input: {
  projectId: string;
  cwd: string;
  args: string[];
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<{ stdout: string; stderr: string }> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  if (mode === "mock") {
    return { ok: true, value: { stdout: "", stderr: "" } };
  }

  const authenticated = needsAuthentication(input.args);
  if (authenticated && existsSync(join(input.cwd, ".git"))) {
    const configResult = runAsProjectUser({
      projectId: input.projectId,
      command: "git",
      args: [...HARDENING_ARGS, "config", "--list", "--includes", "--local"],
      cwd: input.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
    });
    const unsafeKeys = findUnsafeGitConfigKeys(configResult.stdout || "");
    if (configResult.error || configResult.status !== 0 || unsafeKeys.length) {
      return {
        ok: false,
        error: "git_failure",
        errorDescription: unsafeKeys.length
          ? `Refusing to use GitHub credentials in this checkout: its git config sets ${[...new Set(unsafeKeys)].join(", ")}. Remove those settings from ${join(input.cwd, ".git/config")}.`
          : "Could not read the checkout's git config."
      };
    }
  }

  const authArgs = authenticated ? ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${authHeaderValue(input.accessToken)}`] : [];
  const processResult = runAsProjectUser({
    projectId: input.projectId,
    command: "git",
    args: [...HARDENING_ARGS, ...authArgs, ...input.args],
    cwd: input.cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0"
    }
  });

  if (processResult.error || processResult.status !== 0) {
    const stderr = sanitizeText((processResult.stderr || "").trim(), input.accessToken);
    const stdout = sanitizeText((processResult.stdout || "").trim(), input.accessToken);
    const details = stderr || stdout || processResult.error?.message || "git command failed.";
    return {
      ok: false,
      error: "git_failure",
      errorDescription: details
    };
  }

  return {
    ok: true,
    value: {
      stdout: processResult.stdout || "",
      stderr: processResult.stderr || ""
    }
  };
}

function upsertGitmodulesEntry(parentRepositoryPath: string, submodulePath: string, repoUrl: string): void {
  const gitmodulesPath = join(parentRepositoryPath, ".gitmodules");
  const section = [`[submodule "${submodulePath}"]`, `\tpath = ${submodulePath}`, `\turl = ${repoUrl}`].join("\n");
  if (!existsSync(gitmodulesPath)) {
    writeFileSync(gitmodulesPath, `${section}\n`, "utf8");
    return;
  }

  const current = readFileSync(gitmodulesPath, "utf8");
  const blockPattern = new RegExp(`\\[submodule "${submodulePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\][\\s\\S]*?(?=\\n\\[submodule "|$)`, "m");
  if (blockPattern.test(current)) {
    const updated = current.replace(blockPattern, section);
    writeFileSync(gitmodulesPath, updated.endsWith("\n") ? updated : `${updated}\n`, "utf8");
    return;
  }

  const suffix = current.endsWith("\n") ? "" : "\n";
  writeFileSync(gitmodulesPath, `${current}${suffix}\n${section}\n`, "utf8");
}

function removeGitmodulesEntry(parentRepositoryPath: string, submodulePath: string): void {
  const gitmodulesPath = join(parentRepositoryPath, ".gitmodules");
  if (!existsSync(gitmodulesPath)) {
    return;
  }
  const current = readFileSync(gitmodulesPath, "utf8");
  const blockPattern = new RegExp(
    `\\n?\\[submodule "${submodulePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\][\\s\\S]*?(?=\\n\\[submodule "|$)`,
    "m"
  );
  const updated = current.replace(blockPattern, "");
  writeFileSync(gitmodulesPath, updated.trim().length === 0 ? "" : `${updated.trim()}\n`, "utf8");
}

function hasLegacySubmodulePath(path: string): boolean {
  return path.startsWith("modules/") && path.length > "modules/".length;
}

function legacyPathToRootPath(path: string): string {
  if (!hasLegacySubmodulePath(path)) {
    return path;
  }
  return path.slice("modules/".length);
}

export function ensureProjectRuntimeLayout(input: {
  storagePath: string;
  projectId: string;
}): RuntimeResult<RuntimePaths> | RuntimeFailure {
  try {
    const projectRootPath = join(input.storagePath, input.projectId);
    const parentRepositoryPath = join(projectRootPath, "repo");
    mkdirSync(projectRootPath, { recursive: true });
    applyProjectOwnership(input.projectId, projectRootPath);
    return {
      ok: true,
      value: {
        storagePath: input.storagePath,
        projectRootPath,
        parentRepositoryPath
      }
    };
  } catch (error) {
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: error instanceof Error ? error.message : "Failed to prepare project runtime layout."
    };
  }
}

export function cloneOrUpdateParentRepository(input: {
  storagePath: string;
  projectId: string;
  githubOrg: string;
  githubRepoName: string;
  defaultBranch: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<RuntimePaths> | RuntimeFailure {
  try {
    enforceProjectPath(input.projectId, join(input.storagePath, input.projectId), input.storagePath);
  } catch (error) {
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: error instanceof Error ? error.message : "Project path is outside source code root."
    };
  }
  const paths = ensureProjectRuntimeLayout({
    storagePath: input.storagePath,
    projectId: input.projectId
  });
  if (!paths.ok) {
    return paths;
  }

  const mode = resolveMode(input.mode);
  const parentRepositoryPath = paths.value.parentRepositoryPath;
  const repoUrl = sanitizedRepoUrl(input.githubOrg, input.githubRepoName);

  if (mode === "mock") {
    try {
      mkdirSync(parentRepositoryPath, { recursive: true });
      return { ok: true, value: paths.value };
    } catch (error) {
      return {
        ok: false,
        error: "storage_failure",
        errorDescription: error instanceof Error ? error.message : "Failed to prepare parent repository path."
      };
    }
  }

  const gitPath = join(parentRepositoryPath, ".git");
  if (!existsSync(gitPath)) {
    const cloneResult = runGitCommand({
      projectId: input.projectId,
      cwd: paths.value.projectRootPath,
      args: ["clone", repoUrl, "repo"],
      accessToken: input.accessToken,
      mode
    });
    if (!cloneResult.ok) {
      return cloneResult;
    }
    return { ok: true, value: paths.value };
  }

  const remoteResult = runGitCommand({
    projectId: input.projectId,
    cwd: parentRepositoryPath,
    args: ["remote", "get-url", "origin"],
    accessToken: input.accessToken,
    mode
  });
  if (!remoteResult.ok) {
    return remoteResult;
  }
  if (remoteResult.value.stdout.trim() !== repoUrl) {
    const setRemoteResult = runGitCommand({
      projectId: input.projectId,
      cwd: parentRepositoryPath,
      args: ["remote", "set-url", "origin", repoUrl],
      accessToken: input.accessToken,
      mode
    });
    if (!setRemoteResult.ok) {
      return setRemoteResult;
    }
  }

  const fetchResult = runGitCommand({
    projectId: input.projectId,
    cwd: parentRepositoryPath,
    args: ["fetch", "origin", input.defaultBranch],
    accessToken: input.accessToken,
    mode
  });
  if (!fetchResult.ok) {
    return fetchResult;
  }

  // Resetting the default branch must never lose an agent's work: stash uncommitted changes and keep
  // local default-branch commits that are not on the remote on a rescue branch.
  const rescue = preserveLocalWork({
    projectId: input.projectId,
    cwd: parentRepositoryPath,
    defaultBranch: input.defaultBranch,
    accessToken: input.accessToken,
    mode
  });
  if (!rescue.ok) {
    return rescue;
  }

  for (const args of [
    ["checkout", "-B", input.defaultBranch, `origin/${input.defaultBranch}`],
    ["merge", "--ff-only", `origin/${input.defaultBranch}`]
  ]) {
    const result = runGitCommand({
      projectId: input.projectId,
      cwd: parentRepositoryPath,
      args,
      accessToken: input.accessToken,
      mode
    });
    if (!result.ok) {
      return result;
    }
  }

  return { ok: true, value: paths.value };
}

function preserveLocalWork(input: {
  projectId: string;
  cwd: string;
  defaultBranch: string;
  accessToken: string;
  mode: GitRuntimeMode;
}): RuntimeResult<null> | RuntimeFailure {
  const git = (args: string[]) =>
    runGitCommand({ projectId: input.projectId, cwd: input.cwd, args, accessToken: input.accessToken, mode: input.mode });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");

  const status = git(["status", "--porcelain"]);
  if (!status.ok) {
    return status;
  }
  if (status.value.stdout.trim()) {
    const stash = git(["stash", "push", "--include-untracked", "-m", `rf: uncommitted changes saved before refresh ${stamp}`]);
    if (!stash.ok) {
      return stash;
    }
  }

  const ahead = git(["rev-list", "--count", `origin/${input.defaultBranch}..refs/heads/${input.defaultBranch}`]);
  if (ahead.ok && Number(ahead.value.stdout.trim()) > 0) {
    const branch = git(["branch", `rf/rescued-${input.defaultBranch}-${stamp}`, `refs/heads/${input.defaultBranch}`]);
    if (!branch.ok) {
      return branch;
    }
  }
  return { ok: true, value: null };
}

export type SessionBranchPush =
  | { pushed: true; branch: string; commits: number }
  | { pushed: false; branch?: string; reason: "nothing_to_push" | "detached_head" };

/**
 * Pushes the branch a session left checked out, for review. Never the default branch (work committed there
 * is moved to `fallbackBranch` first), never forced, to the project's GitHub repository by explicit URL
 * (not the checkout's own remote config) and without hooks.
 */
export function pushSessionBranch(input: {
  projectId: string;
  parentRepositoryPath: string;
  githubOrg: string;
  githubRepoName: string;
  defaultBranch: string;
  fallbackBranch: string;
  /** Push this branch instead of whatever HEAD is (a session whose worktree is gone, run from the shared checkout). */
  branch?: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<SessionBranchPush> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  if (mode === "mock") {
    return { ok: true, value: { pushed: true, branch: input.fallbackBranch, commits: 1 } };
  }
  const git = (args: string[]) =>
    runGitCommand({ projectId: input.projectId, cwd: input.parentRepositoryPath, args, accessToken: input.accessToken, mode });

  if (input.branch !== undefined && (input.branch === input.defaultBranch || !SAFE_BRANCH_NAME.test(input.branch))) {
    return { ok: false, error: "git_failure", errorDescription: `Refusing to push branch "${input.branch}".` };
  }
  const head = input.branch ? undefined : git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (head && !head.ok) {
    return head;
  }
  let branch = input.branch ?? head!.value.stdout.trim();
  if (branch === "HEAD") {
    return { ok: true, value: { pushed: false, reason: "detached_head" } };
  }

  const base = `origin/${input.defaultBranch}`;
  const aheadOf = (ref: string) => {
    const count = git(["rev-list", "--count", `${base}..${ref}`]);
    return count.ok ? Number(count.value.stdout.trim()) || 0 : 0;
  };

  if (branch === input.defaultBranch) {
    if (aheadOf("HEAD") === 0) {
      return { ok: true, value: { pushed: false, branch, reason: "nothing_to_push" } };
    }
    const moved = git(["branch", input.fallbackBranch, "HEAD"]);
    if (!moved.ok) {
      return moved;
    }
    branch = input.fallbackBranch;
  }

  if (!SAFE_BRANCH_NAME.test(branch) || branch === input.defaultBranch) {
    return { ok: false, error: "git_failure", errorDescription: `Refusing to push branch "${branch}".` };
  }
  const commits = aheadOf(`refs/heads/${branch}`);
  if (commits === 0) {
    return { ok: true, value: { pushed: false, branch, reason: "nothing_to_push" } };
  }

  const push = git([
    "push",
    "--no-verify",
    "--no-follow-tags",
    sanitizedRepoUrl(input.githubOrg, input.githubRepoName),
    `refs/heads/${branch}:refs/heads/${branch}`
  ]);
  if (!push.ok) {
    return push;
  }
  return { ok: true, value: { pushed: true, branch, commits } };
}

export function addOrSyncSubmodule(input: {
  projectId: string;
  parentRepositoryPath: string;
  submodulePath: string;
  githubOrg: string;
  githubRepoName: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<{ submodulePath: string; repoUrl: string }> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  const repoUrl = sanitizedRepoUrl(input.githubOrg, input.githubRepoName);
  const absoluteSubmodulePath = join(input.parentRepositoryPath, input.submodulePath);

  if (mode === "mock") {
    try {
      mkdirSync(absoluteSubmodulePath, { recursive: true });
      upsertGitmodulesEntry(input.parentRepositoryPath, input.submodulePath, repoUrl);
      return {
        ok: true,
        value: {
          submodulePath: input.submodulePath,
          repoUrl
        }
      };
    } catch (error) {
      return {
        ok: false,
        error: "storage_failure",
        errorDescription: error instanceof Error ? error.message : "Failed to create submodule path."
      };
    }
  }

  const addResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["submodule", "add", "--force", repoUrl, input.submodulePath],
    accessToken: input.accessToken,
    mode
  });
  if (!addResult.ok) {
    return addResult;
  }

  const syncResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["submodule", "sync", "--", input.submodulePath],
    accessToken: input.accessToken,
    mode
  });
  if (!syncResult.ok) {
    return syncResult;
  }

  const updateResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["submodule", "update", "--init", "--recursive", input.submodulePath],
    accessToken: input.accessToken,
    mode
  });
  if (!updateResult.ok) {
    return updateResult;
  }

  return {
    ok: true,
    value: {
      submodulePath: input.submodulePath,
      repoUrl
    }
  };
}

export function migrateLegacySubmodulePaths(input: {
  projectId: string;
  parentRepositoryPath: string;
  moduleRepositories: ServiceRepository[];
  accessToken: string;
  defaultBranch: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<Array<{ repositoryId: string; oldPath: string; newPath: string }>> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  const migrations = input.moduleRepositories
    .filter((repository) => hasLegacySubmodulePath(repository.submodulePath))
    .map((repository) => ({
      repositoryId: repository.id,
      oldPath: repository.submodulePath,
      newPath: legacyPathToRootPath(repository.submodulePath)
    }))
    .filter((mapping) => mapping.oldPath !== mapping.newPath);

  if (migrations.length === 0) {
    return { ok: true, value: [] };
  }

  try {
    for (const migration of migrations) {
      const oldPathAbsolute = join(input.parentRepositoryPath, migration.oldPath);
      const newPathAbsolute = join(input.parentRepositoryPath, migration.newPath);
      if (existsSync(oldPathAbsolute) && !existsSync(newPathAbsolute)) {
        mkdirSync(join(input.parentRepositoryPath), { recursive: true });
        renameSync(oldPathAbsolute, newPathAbsolute);
      }
    }

    const gitmodulesPath = join(input.parentRepositoryPath, ".gitmodules");
    if (existsSync(gitmodulesPath)) {
      let content = readFileSync(gitmodulesPath, "utf8");
      for (const migration of migrations) {
        content = content.replaceAll(`[submodule "${migration.oldPath}"]`, `[submodule "${migration.newPath}"]`);
        content = content.replaceAll(`path = ${migration.oldPath}`, `path = ${migration.newPath}`);
      }
      writeFileSync(gitmodulesPath, content, "utf8");
    }
  } catch (error) {
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: error instanceof Error ? error.message : "Failed while migrating legacy submodule paths."
    };
  }

  if (mode === "mock") {
    return { ok: true, value: migrations };
  }

  const addResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["add", "-A"],
    accessToken: input.accessToken,
    mode
  });
  if (!addResult.ok) {
    return addResult;
  }

  const statusResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["status", "--porcelain"],
    accessToken: input.accessToken,
    mode
  });
  if (!statusResult.ok) {
    return statusResult;
  }

  if (!statusResult.value.stdout.trim()) {
    return { ok: true, value: migrations };
  }

  const commitResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["commit", "-m", "chore: migrate submodule paths to root layout"],
    accessToken: input.accessToken,
    mode
  });
  if (!commitResult.ok) {
    return commitResult;
  }

  const pushResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["push", "origin", input.defaultBranch],
    accessToken: input.accessToken,
    mode
  });
  if (!pushResult.ok) {
    return pushResult;
  }

  return { ok: true, value: migrations };
}

export function commitAndPushParent(input: {
  projectId: string;
  parentRepositoryPath: string;
  defaultBranch: string;
  message: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<{ committed: boolean }> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  if (mode === "mock") {
    return { ok: true, value: { committed: true } };
  }

  const statusResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["status", "--porcelain"],
    accessToken: input.accessToken,
    mode
  });
  if (!statusResult.ok) {
    return statusResult;
  }

  if (!statusResult.value.stdout.trim()) {
    return { ok: true, value: { committed: false } };
  }

  for (const args of [
    ["config", "user.email", "recursive-factory-bot@local"],
    ["config", "user.name", "Recursive Factory Bot"],
    ["add", "-A"],
    ["commit", "-m", input.message],
    ["push", "origin", input.defaultBranch]
  ]) {
    const result = runGitCommand({
      projectId: input.projectId,
      cwd: input.parentRepositoryPath,
      args,
      accessToken: input.accessToken,
      mode
    });
    if (!result.ok) {
      return result;
    }
  }

  return { ok: true, value: { committed: true } };
}

export function removeSubmoduleAndCommitParent(input: {
  projectId: string;
  parentRepositoryPath: string;
  submodulePath: string;
  repositoryName: string;
  defaultBranch: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<{ committed: boolean }> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  const absoluteSubmodulePath = join(input.parentRepositoryPath, input.submodulePath);

  if (mode === "mock") {
    try {
      rmSync(absoluteSubmodulePath, { recursive: true, force: true });
      removeGitmodulesEntry(input.parentRepositoryPath, input.submodulePath);
    } catch (error) {
      return {
        ok: false,
        error: "storage_failure",
        errorDescription: error instanceof Error ? error.message : "Failed to remove submodule from parent repository."
      };
    }
    return commitAndPushParent({
      projectId: input.projectId,
      parentRepositoryPath: input.parentRepositoryPath,
      defaultBranch: input.defaultBranch,
      message: `chore: remove submodule ${input.repositoryName}`,
      accessToken: input.accessToken,
      mode
    });
  }

  const statusBefore = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["ls-files", "--error-unmatch", input.submodulePath],
    accessToken: input.accessToken,
    mode
  });

  if (statusBefore.ok) {
    const rmResult = runGitCommand({
      projectId: input.projectId,
      cwd: input.parentRepositoryPath,
      args: ["rm", "-f", input.submodulePath],
      accessToken: input.accessToken,
      mode
    });
    if (!rmResult.ok) {
      return rmResult;
    }
  } else if (existsSync(absoluteSubmodulePath)) {
    // Path exists but isn't tracked as a git submodule entry.
    rmSync(absoluteSubmodulePath, { recursive: true, force: true });
  }

  removeGitmodulesEntry(input.parentRepositoryPath, input.submodulePath);

  return commitAndPushParent({
    projectId: input.projectId,
    parentRepositoryPath: input.parentRepositoryPath,
    defaultBranch: input.defaultBranch,
    message: `chore: remove submodule ${input.repositoryName}`,
    accessToken: input.accessToken,
    mode
  });
}

export function resetParentWorkingTree(input: {
  projectId: string;
  parentRepositoryPath: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<null> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  if (mode === "mock") {
    return { ok: true, value: null };
  }

  for (const args of [
    ["reset", "--hard", "HEAD"],
    ["clean", "-fd"]
  ]) {
    const result = runGitCommand({
      projectId: input.projectId,
      cwd: input.parentRepositoryPath,
      args,
      accessToken: input.accessToken,
      mode
    });
    if (!result.ok) {
      return result;
    }
  }

  return { ok: true, value: null };
}
