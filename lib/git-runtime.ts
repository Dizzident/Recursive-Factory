import { existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  addSubmoduleFromGitHub,
  cloneFromGitHub,
  fastForwardDefaultBranchOnGitHub,
  fetchBranchFromGitHub,
  gitHubBranchHolds,
  readBranchFromGitHub,
  githubRemoteUrl,
  inspectDefaultBranchMove,
  mirrorDefaultHasHeld,
  pushParentDefaultBranchToGitHub,
  PUSH_BRANCH_MOVED,
  pushReviewBranchToGitHub
} from "@/lib/git-network";
import type { DefaultBranchMove, GitHubHolds, GitNetworkContext } from "@/lib/git-network";
import {
  isSafeRelativePath,
  makeProjectDirectory,
  ProjectFileError,
  readProjectFile,
  removeInProject,
  renameInProject,
  writeProjectFile
} from "@/lib/project-files";
import { ensureProjectUnixIdentity, applyProjectOwnership, enforceProjectPath, runAsProjectUser } from "@/lib/project-user-runtime";
import type { HeldFiles, ServiceRepository } from "@/lib/types";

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
  /**
   * Set only when git ran to its own end. `merge` names its conflicts on stdout and `merge-file` writes its result
   * there; a git that was killed (for example for too much output) left only part of it.
   */
  completed?: { status: number; stdout: string };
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

/*
 * Checkouts are written by agents running as the project user, so their .git/config and hooks are untrusted.
 * So:
 *  - no command in a checkout is ever given the GitHub token; traffic that needs it runs as another user in a private
 *    mirror (lib/git-network.ts), and code moves between the two as git bundles;
 *  - every command runs with hooks, fsmonitor, credential helpers and askpass disabled, https only;
 *  - before a GitHub operation for a checkout its config is checked for settings that run programs or
 *    reroute/downgrade traffic (proxies, sslVerify, url rewrites, filters, includes…) and refused if present.
 */
export const HARDENING_ARGS = [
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

const NETWORK_COMMANDS = new Set(["clone", "fetch", "pull", "push", "ls-remote"]);

/** Commands that talk to a remote. They never run in a checkout: see lib/git-network.ts. */
function isNetworkCommand(args: string[]): boolean {
  return NETWORK_COMMANDS.has(args[0]) || (args[0] === "submodule" && (args[1] === "add" || args[1] === "update"));
}

function spawnCheckoutGit(projectId: string, cwd: string, args: string[], options: { input?: string; stdoutFd?: number; timeoutMs?: number; maxOutputBytes?: number; env?: Record<string, string> } = {}) {
  const { env, ...rest } = options;
  return runAsProjectUser({
    projectId,
    command: "git",
    args: [...HARDENING_ARGS, ...args],
    cwd,
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
    ...rest
  });
}

function unsafeConfigReason(projectId: string, cwd: string): string | undefined {
  if (!existsSync(join(cwd, ".git"))) {
    return undefined;
  }
  const config = spawnCheckoutGit(projectId, cwd, ["config", "--list", "--includes", "--local"]);
  if (config.error || config.status !== 0) {
    return "Could not read the checkout's git config.";
  }
  const unsafeKeys = findUnsafeGitConfigKeys(config.stdout || "");
  return unsafeKeys.length
    ? `Refusing to use GitHub credentials in this checkout: its git config sets ${[...new Set(unsafeKeys)].join(", ")}. Remove those settings from ${join(cwd, ".git/config")}.`
    : undefined;
}

function networkContext(projectId: string, accessToken: string): GitNetworkContext {
  return {
    projectId,
    accessToken,
    hardeningArgs: HARDENING_ARGS,
    checkout: (cwd, args, options) => spawnCheckoutGit(projectId, cwd, args, options),
    makeDirectory: (cwd, path) => runAsProjectUser({ projectId, command: "mkdir", args: ["-p", "--", path], cwd }),
    unsafeConfig: (cwd) => unsafeConfigReason(projectId, cwd)
  };
}

/** One hardened local git command as the project user (hooks, fsmonitor, askpass off), without any GitHub key. */
export function runGit(input: {
  projectId: string;
  cwd: string;
  args: string[];
  /** Text for git's standard input, for example the blob `hash-object --stdin` writes. */
  input?: string;
  /** Kills git after this long, and the call fails. Without it there is no limit. */
  timeoutMs?: number;
  /** The call fails when git prints more. Without it the limit is 1 MiB. */
  maxOutputBytes?: number;
  mode?: GitRuntimeMode;
  /** Extra variables for git, for example `GIT_GRAFT_FILE=/dev/null` to read history without grafts. */
  env?: Record<string, string>;
}): RuntimeResult<{ stdout: string; stderr: string }> | RuntimeFailure {
  return runGitCommand(input);
}

export function resolveGitMode(mode?: GitRuntimeMode): GitRuntimeMode {
  return resolveMode(mode);
}

/** Config keys that let git combine files by something other than its own rules, whichever scope sets them. */
const MERGE_OVERRIDE_KEY = /^(merge\..+\.driver|merge\.default|branch\..+\.mergeoptions|attr\.tree)$/is;
/** Files in the git directory that change how files combine, or which history a merge starts from. The app writes none. */
const MERGE_OVERRIDE_FILES = ["info/attributes", "info/grafts", "shallow"];
const MAX_OVERRIDE_FILE_BYTES = 256 * 1024;

export type MergeOverrides = { ok: true; found: string[] } | { ok: false; reason: string };

/**
 * Whether a file has a line that is not blank or a comment; `undefined` when that cannot be told. Git reads the content
 * as the project user; the app itself only asks for the file's type and size.
 */
function hasActiveLine(git: (args: string[]) => ReturnType<typeof runGit>, path: string): boolean | undefined {
  try {
    const file = statSync(path);
    // A pipe or a device would keep git reading for ever.
    if (!file.isFile() || file.size > MAX_OVERRIDE_FILE_BYTES) {
      return undefined;
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined;
  }
  // The project user may run git but not `cat`: git stores the bytes, following links as a merge would, and prints them.
  const stored = git(["hash-object", "-w", "--no-filters", "--", path]);
  const content = stored.ok ? git(["cat-file", "blob", stored.value.stdout.trim()]) : stored;
  return content.ok ? content.value.stdout.split("\n").some((line) => !/^[ \t\r]*(#|$)/.test(line)) : undefined;
}

/**
 * What in a worktree's git setup could change how a merge there combines files: merge drivers, `merge.default`, merge
 * options of any branch and `attr.tree` in any config git reads there (includes followed), and any active line of
 * `info/attributes`, `info/grafts` or `shallow`. `found` holds key names (never values) and those files' paths; they are
 * repository text. Anything that cannot be read is a failure, never "nothing found". The answer is only true when it is
 * given: an agent of the project can change all of these afterwards (threat-model gap 21).
 */
export function findMergeOverrides(input: { projectId: string; cwd: string; mode?: GitRuntimeMode }): MergeOverrides {
  if (resolveMode(input.mode) === "mock") {
    return { ok: true, found: [] };
  }
  // Without this, a replacement ref for a file's blob would show this check other content than the merge reads.
  const git = (args: string[]) => runGit({ ...input, args: ["-c", "core.useReplaceRefs=false", ...args] });
  const config = git(["config", "--list", "--includes", "--name-only", "-z"]);
  if (!config.ok) {
    return { ok: false, reason: "its git config could not be read" };
  }
  const found = [...new Set(config.value.stdout.split("\0").filter((key) => MERGE_OVERRIDE_KEY.test(key)))];

  for (const name of MERGE_OVERRIDE_FILES) {
    const located = git(["rev-parse", "--git-path", name]);
    if (!located.ok || !located.value.stdout.trim()) {
      return { ok: false, reason: `its ${name} file could not be located` };
    }
    const path = resolve(input.cwd, located.value.stdout.replace(/\n$/, ""));
    const active = hasActiveLine(git, path);
    if (active === undefined) {
      return { ok: false, reason: `${path} could not be read` };
    }
    if (active) {
      found.push(path);
    }
  }
  return { ok: true, found };
}

/** Whether a branch on GitHub holds a commit (lib/git-network.ts). Nothing in a checkout is read or written. */
export function isOnGitHub(input: {
  projectId: string;
  githubOrg: string;
  githubRepoName: string;
  branch: string;
  commit: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<GitHubHolds> | RuntimeFailure {
  if (resolveMode(input.mode) === "mock") {
    return { ok: true, value: true };
  }
  return gitHubBranchHolds(networkContext(input.projectId, input.accessToken), {
    repository: { owner: input.githubOrg, name: input.githubRepoName },
    branch: input.branch,
    commit: input.commit
  });
}

export const SAFE_BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/;

/** Updates `origin/<branch>` in a checkout from GitHub. */
export function fetchRemoteBranch(input: {
  projectId: string;
  cwd: string;
  githubOrg: string;
  githubRepoName: string;
  branch: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<null> | RuntimeFailure {
  if (resolveMode(input.mode) === "mock") {
    return { ok: true, value: null };
  }
  return fetchBranchFromGitHub(networkContext(input.projectId, input.accessToken), {
    repository: { owner: input.githubOrg, name: input.githubRepoName },
    checkoutPath: input.cwd,
    branch: input.branch
  });
}

/** The commit GitHub's branch is at now, with its history brought into the checkout. Never a ref read before. */
export function readRemoteBranchTip(input: {
  projectId: string;
  cwd: string;
  githubOrg: string;
  githubRepoName: string;
  branch: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<string> | RuntimeFailure {
  if (resolveMode(input.mode) === "mock") {
    return { ok: false, error: "git_failure", errorDescription: "GitHub is not read in mock mode." };
  }
  return readBranchFromGitHub(networkContext(input.projectId, input.accessToken), {
    repository: { owner: input.githubOrg, name: input.githubRepoName },
    checkoutPath: input.cwd,
    branch: input.branch
  });
}

function runGitCommand(input: {
  projectId: string;
  cwd: string;
  args: string[];
  input?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  mode?: GitRuntimeMode;
  env?: Record<string, string>;
}): RuntimeResult<{ stdout: string; stderr: string }> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  if (mode === "mock") {
    return { ok: true, value: { stdout: "", stderr: "" } };
  }

  if (isNetworkCommand(input.args)) {
    return { ok: false, error: "git_failure", errorDescription: `"git ${input.args[0]}" cannot run in a checkout.` };
  }

  const processResult = spawnCheckoutGit(input.projectId, input.cwd, input.args, { input: input.input, timeoutMs: input.timeoutMs, maxOutputBytes: input.maxOutputBytes, env: input.env });
  if (processResult.error || processResult.status !== 0) {
    const stderr = (processResult.stderr || "").trim();
    const stdout = (processResult.stdout || "").trim();
    return {
      ok: false,
      error: "git_failure",
      errorDescription: stderr || stdout || processResult.error?.message || "git command failed.",
      ...(processResult.error || processResult.status === null ? {} : { completed: { status: processResult.status, stdout: processResult.stdout || "" } })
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

/** `.gitmodules` is in a checkout the project's user controls: read and written only as that user. */
function readGitmodules(projectId: string, parentRepositoryPath: string): string | undefined {
  return readProjectFile(ensureProjectUnixIdentity(projectId), join(parentRepositoryPath, ".gitmodules"));
}

function writeGitmodules(projectId: string, parentRepositoryPath: string, content: string): void {
  writeProjectFile(ensureProjectUnixIdentity(projectId), join(parentRepositoryPath, ".gitmodules"), content);
}

function upsertGitmodulesEntry(projectId: string, parentRepositoryPath: string, submodulePath: string, repoUrl: string): void {
  const section = [`[submodule "${submodulePath}"]`, `\tpath = ${submodulePath}`, `\turl = ${repoUrl}`].join("\n");
  const current = readGitmodules(projectId, parentRepositoryPath);
  if (current === undefined) {
    writeGitmodules(projectId, parentRepositoryPath, `${section}\n`);
    return;
  }

  const blockPattern = new RegExp(`\\[submodule "${submodulePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\][\\s\\S]*?(?=\\n\\[submodule "|$)`, "m");
  if (blockPattern.test(current)) {
    const updated = current.replace(blockPattern, section);
    writeGitmodules(projectId, parentRepositoryPath, updated.endsWith("\n") ? updated : `${updated}\n`);
    return;
  }

  const suffix = current.endsWith("\n") ? "" : "\n";
  writeGitmodules(projectId, parentRepositoryPath, `${current}${suffix}\n${section}\n`);
}

function removeGitmodulesEntry(projectId: string, parentRepositoryPath: string, submodulePath: string): void {
  const current = readGitmodules(projectId, parentRepositoryPath);
  if (current === undefined) {
    return;
  }
  const blockPattern = new RegExp(
    `\\n?\\[submodule "${submodulePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\][\\s\\S]*?(?=\\n\\[submodule "|$)`,
    "m"
  );
  const updated = current.replace(blockPattern, "");
  writeGitmodules(projectId, parentRepositoryPath, updated.trim().length === 0 ? "" : `${updated.trim()}\n`);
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
  const repository = { owner: input.githubOrg, name: input.githubRepoName };
  const repoUrl = githubRemoteUrl(repository);

  if (mode === "mock") {
    try {
      makeProjectDirectory(ensureProjectUnixIdentity(input.projectId), parentRepositoryPath);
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
    const cloneResult = cloneFromGitHub(networkContext(input.projectId, input.accessToken), {
      repository,
      parentDirectory: paths.value.projectRootPath,
      name: "repo",
      defaultBranch: input.defaultBranch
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
      mode
    });
    if (!setRemoteResult.ok) {
      return setRemoteResult;
    }
  }

  const fetchResult = fetchBranchFromGitHub(networkContext(input.projectId, input.accessToken), {
    repository,
    checkoutPath: parentRepositoryPath,
    branch: input.defaultBranch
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
  mode: GitRuntimeMode;
}): RuntimeResult<null> | RuntimeFailure {
  const git = (args: string[]) =>
    runGitCommand({ projectId: input.projectId, cwd: input.cwd, args, mode: input.mode });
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
  | { pushed: true; branch: string; commits: number; held?: HeldFiles }
  | { pushed: false; branch?: string; reason: "nothing_to_push" | "detached_head" | "held_only"; held?: HeldFiles; commits?: number };

/**
 * Whether the project's default branch, as the app last fetched it, has the files a filtered push held back. It uses
 * no key and no network; false when it cannot be read.
 */
export function defaultBranchHasHeldFiles(input: {
  projectId: string;
  githubOrg: string;
  githubRepoName: string;
  defaultBranch: string;
  held: HeldFiles;
}): boolean {
  return (
    mirrorDefaultHasHeld(networkContext(input.projectId, ""), {
      repository: { owner: input.githubOrg, name: input.githubRepoName },
      defaultBranch: input.defaultBranch,
      held: input.held
    }) === true
  );
}

/**
 * Pushes the branch a session left checked out, for review. Never the default branch (work committed there
 * is moved to `fallbackBranch` first), never forced, to the project's GitHub repository by explicit URL
 * (not the checkout's own remote config) and without hooks, through the git user (lib/git-network.ts).
 */
/** Where uncommitted work and unpushed commits are saved (`rf/rescued-…`). Local only: never pushed. */
export function isRescueBranch(branch: string): boolean {
  return /(^|\/)rf\/rescued-/i.test(branch);
}

export function pushSessionBranch(input: {
  projectId: string;
  parentRepositoryPath: string;
  githubOrg: string;
  githubRepoName: string;
  defaultBranch: string;
  fallbackBranch: string;
  /** Push this branch instead of whatever HEAD is (a session whose worktree is gone, run from the shared checkout). */
  branch?: string;
  /** The only branches this push may write. By default just `fallbackBranch`. */
  reviewBranches?: readonly string[];
  /** With `branch`: send it only while it is at this commit, else fail with `PUSH_BRANCH_MOVED`. */
  expectedCommit?: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<SessionBranchPush> | RuntimeFailure {
  const mode = resolveMode(input.mode);
  if (mode === "mock") {
    return { ok: true, value: { pushed: true, branch: input.fallbackBranch, commits: 1 } };
  }
  const git = (args: string[]) =>
    runGitCommand({ projectId: input.projectId, cwd: input.parentRepositoryPath, args, mode });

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

  if (isRescueBranch(branch) || !SAFE_BRANCH_NAME.test(branch) || branch === input.defaultBranch) {
    return { ok: false, error: "git_failure", errorDescription: `Refusing to push branch "${branch}".` };
  }
  // Before counting: a branch reset to the default one, or deleted, must not pass for one with nothing to push.
  if (input.expectedCommit !== undefined) {
    const tip = git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    if (!tip.ok || tip.value.stdout.trim() !== input.expectedCommit) {
      return { ok: false, error: "git_failure", errorDescription: PUSH_BRANCH_MOVED };
    }
  }
  const commits = aheadOf(input.expectedCommit ?? `refs/heads/${branch}`);
  if (commits === 0) {
    return { ok: true, value: { pushed: false, branch, reason: "nothing_to_push" } };
  }

  const push = pushReviewBranchToGitHub(networkContext(input.projectId, input.accessToken), {
    repository: { owner: input.githubOrg, name: input.githubRepoName },
    checkoutPath: input.parentRepositoryPath,
    branch,
    defaultBranch: input.defaultBranch,
    reviewBranches: [input.fallbackBranch, ...(input.reviewBranches ?? [])],
    expectedCommit: input.expectedCommit
  });
  if (!push.ok) {
    return push;
  }
  const { pushed, held } = push.value;
  if (!pushed) {
    return { ok: true, value: { pushed: false, branch, reason: held ? "held_only" : "nothing_to_push", held, commits } };
  }
  return { ok: true, value: { pushed: true, branch, commits, ...(held ? { held } : {}) } };
}

/** GitHub's default branch, `source` and the first-parent commits between them (lib/auto-update/main-move.ts). */
export function inspectMainMove(input: {
  projectId: string;
  githubOrg: string;
  githubRepoName: string;
  defaultBranch: string;
  source: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<DefaultBranchMove> | RuntimeFailure {
  if (resolveMode(input.mode) === "mock") {
    return { ok: false, error: "git_failure", errorDescription: "GitHub is not used in mock mode." };
  }
  return inspectDefaultBranchMove(networkContext(input.projectId, input.accessToken), {
    repository: { owner: input.githubOrg, name: input.githubRepoName },
    defaultBranch: input.defaultBranch,
    source: input.source
  });
}

/** The app's fast-forward of the default branch on GitHub, never forced (lib/git-network.ts). */
export function fastForwardMain(input: {
  projectId: string;
  githubOrg: string;
  githubRepoName: string;
  defaultBranch: string;
  /** The branch `target` is on, fetched too, so that the mirror holds it. */
  source: string;
  target: string;
  expectedTip: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<null> | RuntimeFailure {
  if (resolveMode(input.mode) === "mock") {
    return { ok: false, error: "git_failure", errorDescription: "GitHub is not used in mock mode." };
  }
  return fastForwardDefaultBranchOnGitHub(networkContext(input.projectId, input.accessToken), {
    repository: { owner: input.githubOrg, name: input.githubRepoName },
    defaultBranch: input.defaultBranch,
    source: input.source,
    target: input.target,
    expectedTip: input.expectedTip
  });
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
  const repository = { owner: input.githubOrg, name: input.githubRepoName };
  const repoUrl = githubRemoteUrl(repository);

  if (mode === "mock") {
    try {
      if (!isSafeRelativePath(input.submodulePath)) {
        throw new ProjectFileError("outside", input.submodulePath);
      }
      makeProjectDirectory(ensureProjectUnixIdentity(input.projectId), join(input.parentRepositoryPath, input.submodulePath));
      upsertGitmodulesEntry(input.projectId, input.parentRepositoryPath, input.submodulePath, repoUrl);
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

  const addResult = addSubmoduleFromGitHub(networkContext(input.projectId, input.accessToken), {
    repository,
    parentPath: input.parentRepositoryPath,
    submodulePath: input.submodulePath
  });
  if (!addResult.ok) {
    return addResult;
  }

  return {
    ok: true,
    value: {
      submodulePath: input.submodulePath,
      repoUrl
    }
  };
}

function pushParentDefaultBranch(input: {
  projectId: string;
  parentRepositoryPath: string;
  githubOrg: string;
  githubRepoName: string;
  defaultBranch: string;
  accessToken: string;
}): RuntimeResult<null> | RuntimeFailure {
  return pushParentDefaultBranchToGitHub(networkContext(input.projectId, input.accessToken), {
    repository: { owner: input.githubOrg, name: input.githubRepoName },
    checkoutPath: input.parentRepositoryPath,
    defaultBranch: input.defaultBranch
  });
}

export function migrateLegacySubmodulePaths(input: {
  projectId: string;
  parentRepositoryPath: string;
  moduleRepositories: ServiceRepository[];
  /** The parent repository on GitHub, from the app's records (never from the checkout's config). */
  githubOrg: string;
  githubRepoName: string;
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
    const owner = ensureProjectUnixIdentity(input.projectId);
    for (const migration of migrations) {
      if (!isSafeRelativePath(migration.oldPath) || !isSafeRelativePath(migration.newPath)) {
        throw new ProjectFileError("outside", migration.oldPath);
      }
      renameInProject(owner, input.parentRepositoryPath, migration.oldPath, migration.newPath);
    }

    let content = readGitmodules(input.projectId, input.parentRepositoryPath);
    if (content !== undefined) {
      for (const migration of migrations) {
        content = content.replaceAll(`[submodule "${migration.oldPath}"]`, `[submodule "${migration.newPath}"]`);
        content = content.replaceAll(`path = ${migration.oldPath}`, `path = ${migration.newPath}`);
      }
      writeGitmodules(input.projectId, input.parentRepositoryPath, content);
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
    mode
  });
  if (!addResult.ok) {
    return addResult;
  }

  const statusResult = runGitCommand({
    projectId: input.projectId,
    cwd: input.parentRepositoryPath,
    args: ["status", "--porcelain"],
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
    mode
  });
  if (!commitResult.ok) {
    return commitResult;
  }

  const pushResult = pushParentDefaultBranch(input);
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
  /** The parent repository on GitHub, from the app's records (never from the checkout's config). */
  githubOrg: string;
  githubRepoName: string;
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
    ["commit", "-m", input.message]
  ]) {
    const result = runGitCommand({
      projectId: input.projectId,
      cwd: input.parentRepositoryPath,
      args,
      mode
    });
    if (!result.ok) {
      return result;
    }
  }

  const pushed = pushParentDefaultBranch(input);
  if (!pushed.ok) {
    return pushed;
  }

  return { ok: true, value: { committed: true } };
}

export function removeSubmoduleAndCommitParent(input: {
  projectId: string;
  parentRepositoryPath: string;
  submodulePath: string;
  repositoryName: string;
  defaultBranch: string;
  /** The parent repository on GitHub, from the app's records (never from the checkout's config). */
  githubOrg: string;
  githubRepoName: string;
  accessToken: string;
  mode?: GitRuntimeMode;
}): RuntimeResult<{ committed: boolean }> | RuntimeFailure {
  const mode = resolveMode(input.mode);

  // Removes only inside the project's own checkout, as the project's user.
  const removeFolder = () => {
    if (!isSafeRelativePath(input.submodulePath)) {
      throw new ProjectFileError("outside", input.submodulePath);
    }
    removeInProject(ensureProjectUnixIdentity(input.projectId), input.parentRepositoryPath, input.submodulePath);
  };
  const failure = (error: unknown): RuntimeFailure => ({
    ok: false,
    error: "storage_failure",
    errorDescription: error instanceof Error ? error.message : "Failed to remove submodule from parent repository."
  });

  if (mode === "mock") {
    try {
      removeFolder();
      removeGitmodulesEntry(input.projectId, input.parentRepositoryPath, input.submodulePath);
    } catch (error) {
      return failure(error);
    }
    return commitAndPushParent({
      projectId: input.projectId,
      parentRepositoryPath: input.parentRepositoryPath,
      githubOrg: input.githubOrg,
      githubRepoName: input.githubRepoName,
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
    mode
  });

  if (statusBefore.ok) {
    const rmResult = runGitCommand({
      projectId: input.projectId,
      cwd: input.parentRepositoryPath,
      args: ["rm", "-f", input.submodulePath],
      mode
    });
    if (!rmResult.ok) {
      return rmResult;
    }
  }

  try {
    // Path exists but isn't tracked as a git submodule entry.
    if (!statusBefore.ok) {
      removeFolder();
    }
    removeGitmodulesEntry(input.projectId, input.parentRepositoryPath, input.submodulePath);
  } catch (error) {
    return failure(error);
  }

  return commitAndPushParent({
    projectId: input.projectId,
    parentRepositoryPath: input.parentRepositoryPath,
    githubOrg: input.githubOrg,
    githubRepoName: input.githubRepoName,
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
      mode
    });
    if (!result.ok) {
      return result;
    }
  }

  return { ok: true, value: null };
}
