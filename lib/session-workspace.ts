import { existsSync } from "node:fs";
import { join } from "node:path";

import { hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { createSessionWorktree, defaultSessionBranch, parseBriefBranches, reconcileProjectWorktrees, removeSessionWorktree } from "@/lib/git-worktrees";
import { defaultBranchHasHeldFiles } from "@/lib/git-runtime";
import type { WorktreeInput, WorktreeResult } from "@/lib/git-worktrees";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getGithubAuthorization, getParentRepositoryByProjectId, getSessionById, getSystemSettings, listAllProjects, listSessionsForProject, patchSession } from "@/lib/mock-db";
import type { HeldFiles, Session } from "@/lib/types";

const logger = getLogger("session-workspace");

export function sharedCheckoutPath(projectId: string): string {
  return join(getSystemSettings().sourceCodeRoot, projectId, "repo");
}

/**
 * A session that already ran in the shared checkout before worktrees existed (it has a Claude conversation but no
 * worktree) keeps using it: giving it a new worktree would strand the work it left there.
 */
export function usesSharedCheckout(session: Pick<Session, "worktreePath" | "claudeSessionId" | "claudeRuntimeSessionId">): boolean {
  return !session.worktreePath && Boolean(session.claudeSessionId?.trim() || session.claudeRuntimeSessionId?.trim());
}

/** The directory a session's commands run in: its worktree, else the shared checkout (legacy sessions). */
export function sessionWorkingDirectory(session: Pick<Session, "projectId" | "worktreePath">): string {
  return session.worktreePath ?? sharedCheckoutPath(session.projectId);
}

/**
 * True while a session that still works in the shared checkout (a legacy session, started before worktrees) has a live
 * agent. Sessions with their own worktree never use the shared checkout, so refreshing it cannot disturb them: the
 * refresh only ever updates the shared checkout and never a worktree.
 */
export function sharedCheckoutInUse(projectId: string): boolean {
  return listSessionsForProject(projectId).some((session) => session.status === "executing" && usesSharedCheckout(session) && hasLiveRuntimeForAppSession(session.id));
}

export type SessionWorkspace = { ok: true; cwd: string; worktree: boolean; branch?: string } | { ok: false; reason: string };

export interface WorkspaceDeps {
  createWorktree?: (input: WorktreeInput) => Promise<WorktreeResult>;
  mode?: WorktreeInput["mode"];
  skipInstall?: boolean;
}

/** How long after a preparation a session still counts as starting: its agent may not be live yet. */
export const PREPARATION_GRACE_MS = 30 * 60_000;

// Shared across module copies: the scheduler's maintenance job must see what the routes prepare.
const globalWorkspaces = globalThis as typeof globalThis & {
  __rfPreparingWorkspaces?: { running: Map<string, Promise<SessionWorkspace>>; finishedAt: Map<string, number> };
};
const preparing = (globalWorkspaces.__rfPreparingWorkspaces ??= { running: new Map(), finishedAt: new Map() });

/** Tests reset the database, and with it the session ids; this forgets what was prepared under the old ones. */
export function resetWorkspacePreparationsForTests(): void {
  preparing.running.clear();
  preparing.finishedAt.clear();
}

/** True while a session's workspace is being prepared, and for PREPARATION_GRACE_MS afterwards. */
export function workspaceRecentlyPrepared(sessionId: string, now = Date.now()): boolean {
  const finished = preparing.finishedAt.get(sessionId);
  return preparing.running.has(sessionId) || (finished !== undefined && now - finished < PREPARATION_GRACE_MS);
}

/**
 * Makes sure a session has its own worktree (created on first start, reused on resume or after a restart) and records it
 * on the session. Concurrent callers for the same session share one creation.
 */
export function prepareSessionWorkspace(sessionId: string, deps: WorkspaceDeps = {}): Promise<SessionWorkspace> {
  const existing = preparing.running.get(sessionId);
  if (existing) {
    return existing;
  }
  const work = doPrepare(sessionId, deps).finally(() => {
    preparing.running.delete(sessionId);
    preparing.finishedAt.set(sessionId, Date.now());
  });
  preparing.running.set(sessionId, work);
  return work;
}

async function doPrepare(sessionId: string, deps: WorkspaceDeps): Promise<SessionWorkspace> {
  const session = getSessionById(sessionId);
  if (!session) {
    return { ok: false, reason: "The session no longer exists." };
  }
  if (usesSharedCheckout(session)) {
    return { ok: true, cwd: sharedCheckoutPath(session.projectId), worktree: false };
  }
  const parent = getParentRepositoryByProjectId(session.projectId);
  if (!parent) {
    return { ok: false, reason: "The project has no parent repository." };
  }
  // Only a brief a person wrote names branches; a dispatched session's brief is built from task text and owners' notes.
  const requested = session.dispatchedTaskIds?.length ? {} : parseBriefBranches(session.initialPrompt);
  const authorization = getGithubAuthorization(session.userId, parent.githubOrg);
  try {
    const create = deps.createWorktree ?? createSessionWorktree;
    const result = await create({
      projectId: session.projectId,
      sessionId,
      sourceCodeRoot: getSystemSettings().sourceCodeRoot,
      defaultBranch: parent.defaultBranch,
      baseBranch: session.baseBranch ?? requested.base,
      branchName: session.branchName ?? requested.branch,
      accessToken: authorization?.accessToken,
      githubOrg: parent.githubOrg,
      githubRepoName: parent.githubRepoName,
      mode: deps.mode,
      skipInstall: deps.skipInstall
    });
    if (!result.ok) {
      logger.warn("session worktree unavailable", { projectId: session.projectId, sessionId, errorDescription: result.errorDescription });
      return { ok: false, reason: `Could not prepare the session's own checkout: ${result.errorDescription}` };
    }
    patchSession(sessionId, {
      worktreePath: result.path,
      baseBranch: result.baseBranch,
      branchName: result.branch,
      ...(result.baseCommit ? { baseCommit: result.baseCommit } : {}),
      // Only when an install ran: a later start that finds `node_modules` must not erase a failure.
      ...(result.dependencies === "installed" || result.dependencies === "failed"
        ? { dependencyInstall: { outcome: result.dependencies, durationMs: result.dependencyInstallMs ?? 0, at: new Date().toISOString() } }
        : {})
    });
    return { ok: true, cwd: result.path, worktree: true, branch: result.branch };
  } catch (error) {
    logger.error("session worktree creation threw", { projectId: session.projectId, sessionId, error: serializeError(error) });
    return { ok: false, reason: "Could not prepare the session's own checkout." };
  }
}

export type CleanupOutcome = "removed" | "kept_agent_running" | "kept_unpublished" | "kept_held_files" | "nothing_to_remove" | "failed";

/**
 * Whether the default branch, as last fetched, has the files a push held back. Anything that cannot be read is "no",
 * so the folder stays.
 */
function heldFilesApplied(session: Session, held: HeldFiles): boolean {
  const parent = getParentRepositoryByProjectId(session.projectId);
  if (!parent) {
    return false;
  }
  try {
    return [held, ...(held.earlier ?? [])].every((one) =>
      defaultBranchHasHeldFiles({
        projectId: session.projectId,
        githubOrg: parent.githubOrg,
        githubRepoName: parent.githubRepoName,
        defaultBranch: parent.defaultBranch,
        held: one
      })
    );
  } catch (error) {
    logger.warn("held files could not be checked", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    return false;
  }
}

/**
 * Removes a finished session's worktree (its branch stays). Accepted sessions only once the branch is published or had
 * nothing to publish; failed sessions always (uncommitted work goes to a rescue branch first). A worktree whose agent
 * is still running is left for the next sweep. While a push holds files back that the default branch does not have, the
 * worktree stays whatever the status.
 */
export function cleanupSessionWorktree(sessionId: string, deps: { mode?: WorktreeInput["mode"] } = {}): CleanupOutcome {
  const session = getSessionById(sessionId);
  if (!session?.worktreePath) {
    return "nothing_to_remove";
  }
  if (session.status !== "completed" && session.status !== "failed") {
    return "kept_unpublished";
  }
  const held = session.branchPush?.held;
  if (held && !heldFilesApplied(session, held)) {
    return "kept_held_files";
  }
  const reason = session.branchPush?.reason;
  if (session.status === "completed" && !(session.branchPush?.status === "pushed" || reason === "nothing_to_push" || reason === "held_only")) {
    return "kept_unpublished";
  }
  if (hasLiveRuntimeForAppSession(sessionId)) {
    return "kept_agent_running";
  }
  try {
    const result = removeSessionWorktree({
      projectId: session.projectId,
      sessionId,
      sourceCodeRoot: getSystemSettings().sourceCodeRoot,
      mode: deps.mode
    });
    if (!result.ok) {
      logger.warn("worktree cleanup failed", { projectId: session.projectId, sessionId, errorDescription: result.errorDescription });
      return "failed";
    }
    // worktreePath stays on the record: it tells a later push that the branch lives in the shared checkout's object store.
    return result.removed ? "removed" : "nothing_to_remove";
  } catch (error) {
    logger.error("worktree cleanup threw", { projectId: session.projectId, sessionId, error: serializeError(error) });
    return "failed";
  }
}

/** Cleans up every finished session whose worktree is still around (autopilot scan). */
export function sweepFinishedWorktrees(deps: { mode?: WorktreeInput["mode"] } = {}): string[] {
  const removed: string[] = [];
  for (const project of listAllProjects()) {
    for (const session of listSessionsForProject(project.id)) {
      if (session.worktreePath && existsSync(session.worktreePath) && (session.status === "completed" || session.status === "failed") && cleanupSessionWorktree(session.id, deps) === "removed") {
        removed.push(session.id);
      }
    }
  }
  return removed;
}

export { defaultSessionBranch };

/** At boot: removes worktrees whose session no longer exists (uncommitted work is rescued to a branch first). */
export function reconcileAllWorktrees(deps: { mode?: WorktreeInput["mode"] } = {}): { removed: string[]; kept: string[]; failed: string[] } {
  const total = { removed: [] as string[], kept: [] as string[], failed: [] as string[] };
  const sourceCodeRoot = getSystemSettings().sourceCodeRoot;
  for (const project of listAllProjects()) {
    try {
      const result = reconcileProjectWorktrees({
        projectId: project.id,
        sourceCodeRoot,
        existingSessionIds: new Set(listSessionsForProject(project.id).map((session) => session.id)),
        mode: deps.mode
      });
      total.removed.push(...result.removed);
      total.kept.push(...result.kept);
      total.failed.push(...result.failed);
    } catch (error) {
      logger.error("worktree reconcile failed for a project", { projectId: project.id, error: serializeError(error) });
    }
  }
  return total;
}
