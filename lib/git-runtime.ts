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
  return input.replaceAll(accessToken, "[REDACTED]");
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

  const authHeader = authHeaderValue(input.accessToken);
  const processResult = runAsProjectUser({
    projectId: input.projectId,
    command: "git",
    args: ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${authHeader}`, ...input.args],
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

  for (const args of [
    ["fetch", "origin", input.defaultBranch],
    ["checkout", "-B", input.defaultBranch, `origin/${input.defaultBranch}`],
    ["pull", "--ff-only", "origin", input.defaultBranch]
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
