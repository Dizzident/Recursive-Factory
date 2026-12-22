import { dirname, join } from "node:path";

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function isRootRuntime(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

export function resolveSourceCodeRoot(): string {
  if (process.env.RF_SOURCE_CODE_ROOT?.trim()) {
    return process.env.RF_SOURCE_CODE_ROOT.trim();
  }
  if (isTestRuntime()) {
    return join("/tmp", "recursive-factory", "code");
  }
  if (!isRootRuntime()) {
    return join(process.cwd(), ".data", "code");
  }
  return "/srv/recursive-factory/code";
}

/** The git user's private mirrors and hand-over files (lib/git-network.ts): a rebuildable cache beside the code root. */
export function resolveGitMirrorRoot(): string {
  return process.env.RF_GIT_MIRROR_ROOT?.trim() || join(dirname(resolveSourceCodeRoot()), "git-mirrors");
}

export function resolveRuntimeDataRoot(): string {
  if (process.env.RF_RUNTIME_DATA_ROOT?.trim()) {
    return process.env.RF_RUNTIME_DATA_ROOT.trim();
  }
  if (isTestRuntime()) {
    return join("/tmp", "recursive-factory", "data");
  }
  if (!isRootRuntime()) {
    return join(process.cwd(), ".data");
  }
  return "/srv/recursive-factory/data";
}

export function resolveUserHomeRoot(): string {
  if (process.env.RF_USER_HOME_ROOT?.trim()) {
    return process.env.RF_USER_HOME_ROOT.trim();
  }
  if (isTestRuntime()) {
    return join("/tmp", "recursive-factory", "homes");
  }
  if (!isRootRuntime()) {
    return join(process.cwd(), ".data", "homes");
  }
  return "/srv/recursive-factory/homes";
}

/**
 * Paths pinned by the deployment (e.g. Docker volumes). They take precedence over stored system settings:
 * a stale stored path would silently put checkouts on the container's ephemeral filesystem.
 */
export function deploymentPathOverrides(): { sourceCodeRoot?: string; runtimeDataRoot?: string; userHomeRoot?: string } {
  return {
    sourceCodeRoot: process.env.RF_SOURCE_CODE_ROOT?.trim() || undefined,
    runtimeDataRoot: process.env.RF_RUNTIME_DATA_ROOT?.trim() || undefined,
    userHomeRoot: process.env.RF_USER_HOME_ROOT?.trim() || undefined
  };
}
