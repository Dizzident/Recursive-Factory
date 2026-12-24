/**
 * The code a plan is written against: a read-only, detached worktree at the commit the session will start from
 * (lib/git-base.ts). The shared checkout shows whatever branch was left there, so planners read a stale default branch.
 * One checkout per base commit in `code/<projectId>/plan-checkouts` (outside `worktrees/`, which belongs to sessions),
 * shared by plans that run at the same time and removed once nothing uses it and the base has moved on.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { resolveRef, resolveSessionBase } from "@/lib/git-base";
import { resolveGitMode, runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { parseBriefBranches, projectCheckoutPaths } from "@/lib/git-worktrees";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getGithubAuthorization, getParentRepositoryByProjectId, getSystemSettings } from "@/lib/mock-db";
import { runAsProjectUser } from "@/lib/project-user-runtime";

const logger = getLogger("plan-checkout");

export type PlanCheckout =
  | { ok: true; cwd: string; baseBranch: string; baseCommit?: string; release: () => void }
  | { ok: false; reason: string };

export interface PlanCheckoutInput {
  projectId: string;
  /** Whose GitHub connection fetches the default branch. */
  userId: string;
  /** The session brief: a base branch named there wins. */
  brief: string;
  /** A base already recorded on the session. */
  baseBranch?: string;
  /**
   * Whether a person wrote the brief, so a base branch named in it counts. False for briefs built from tasks: their
   * text, reflections and owners' notes quote branch phrases ("from branch y" stopped it-712 from planning, 2026-12-22).
   */
  briefChoosesBranches?: boolean;
  mode?: GitRuntimeMode;
}

const globalCheckouts = globalThis as typeof globalThis & { __rfPlanCheckoutsInUse?: Map<string, number> };
const inUse = (globalCheckouts.__rfPlanCheckoutsInUse ??= new Map<string, number>());

export function planCheckoutsRoot(sourceCodeRoot: string, projectId: string): string {
  return join(sourceCodeRoot, projectId, "plan-checkouts");
}

/**
 * A detached worktree of one commit of the shared checkout, under `plan-checkouts`; the caller releases it when done.
 * Also what session reflection reads (lib/claude/session-reflection.ts). The project's user can write it.
 */
export function prepareCommitCheckout(input: { projectId: string; commit: string; mode: GitRuntimeMode }): { ok: true; cwd: string; release: () => void } | { ok: false; reason: string } {
  const { projectId, commit, mode } = input;
  const sourceCodeRoot = getSystemSettings().sourceCodeRoot;
  const { sharedRepoPath } = projectCheckoutPaths(sourceCodeRoot, projectId);
  const root = planCheckoutsRoot(sourceCodeRoot, projectId);
  const path = join(root, commit.slice(0, 12));
  const git = (cwd: string, args: string[]) => runGit({ projectId, cwd, args, mode });
  const remove = (target: string) => git(sharedRepoPath, ["worktree", "remove", "--force", target]);
  const intact =
    existsSync(join(path, ".git")) && resolveRef(projectId, path, "HEAD", mode) === commit && git(path, ["status", "--porcelain"]).ok;
  if (!intact) {
    if (existsSync(path)) {
      remove(path);
    }
    git(sharedRepoPath, ["worktree", "prune"]);
    const made = runAsProjectUser({ projectId, command: "mkdir", args: ["-p", root], cwd: sharedRepoPath });
    if (made.status !== 0) {
      return { ok: false, reason: made.stderr.trim() || `could not create ${root}.` };
    }
    const added = git(sharedRepoPath, ["worktree", "add", "--detach", path, commit]);
    if (!added.ok) {
      return { ok: false, reason: added.errorDescription };
    }
  }

  // Tidying old checkouts must not fail the plan. The use count is taken last, so a failure here cannot leave it up.
  try {
    for (const name of readdirSync(root)) {
      const other = join(root, name);
      if (other !== path && !inUse.get(other)) {
        remove(other);
      }
    }
  } catch (error) {
    logger.warn("could not tidy old plan checkouts", { projectId, error: serializeError(error) });
  }
  inUse.set(path, (inUse.get(path) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const left = (inUse.get(path) ?? 1) - 1;
    if (left > 0) inUse.set(path, left);
    else inUse.delete(path);
  };
  return { ok: true, cwd: path, release };
}

export function preparePlanCheckout(input: PlanCheckoutInput): PlanCheckout {
  const { projectId } = input;
  const parent = getParentRepositoryByProjectId(projectId);
  if (!parent) {
    return { ok: false, reason: "The project has no parent repository." };
  }
  const sourceCodeRoot = getSystemSettings().sourceCodeRoot;
  const { sharedRepoPath } = projectCheckoutPaths(sourceCodeRoot, projectId);
  const requestedBase = input.baseBranch ?? (input.briefChoosesBranches === false ? undefined : parseBriefBranches(input.brief).base);
  const mode = resolveGitMode(input.mode);
  if (mode === "mock") {
    return { ok: true, cwd: sharedRepoPath, baseBranch: requestedBase ?? parent.defaultBranch, release: () => undefined };
  }
  const unavailable = (reason: string): PlanCheckout => {
    logger.warn("plan checkout unavailable", { projectId, reason });
    return { ok: false, reason: `Could not prepare the code to plan against: ${reason}` };
  };

  try {
    if (!existsSync(join(sharedRepoPath, ".git"))) {
      return unavailable("the project has no shared checkout yet.");
    }
    const authorization = getGithubAuthorization(input.userId, parent.githubOrg);
    const base = resolveSessionBase({
      projectId,
      sharedRepoPath,
      defaultBranch: parent.defaultBranch,
      requestedBase,
      accessToken: authorization?.accessToken,
      githubOrg: parent.githubOrg,
      githubRepoName: parent.githubRepoName,
      mode
    });
    const commit = base.ref ? resolveRef(projectId, sharedRepoPath, base.ref, mode) : undefined;
    if (!commit) {
      return unavailable(`the branch ${base.baseBranch} does not exist.`);
    }

    const checkout = prepareCommitCheckout({ projectId, commit, mode });
    return checkout.ok ? { ...checkout, baseBranch: base.baseBranch, baseCommit: commit } : unavailable(checkout.reason);
  } catch (error) {
    logger.error("plan checkout threw", { projectId, error: serializeError(error) });
    return { ok: false, reason: "Could not prepare the code to plan against." };
  }
}
