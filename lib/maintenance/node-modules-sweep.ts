// Frees disk by deleting `node_modules` from finished sessions' worktrees; `npm ci` rebuilds it when a session starts
// again. The folder is renamed into `<code>/<project>/trash` first and deleted there, so a deletion that is cut short
// never leaves a half-filled `node_modules` in a worktree. Every rename and removal, and the git check, runs as the project's
// user; the app itself only tests that a trash folder or a `node_modules` exists and lists trash names. The checks here
// cannot stop an agent of the same project from starting, or changing paths, between a check and the rename
// (docs/security/threat-model.md).
import { randomBytes } from "node:crypto";
import { existsSync, opendirSync } from "node:fs";
import { join } from "node:path";

import { hasHostOwnedRuntimeForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { sessionWorktreePath } from "@/lib/git-worktrees";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById, getSystemSettings, listAllProjects, listSessionsForProject } from "@/lib/mock-db";
import { makeProjectDirectory, removeInProjectLater, renameInProject, statProjectFiles } from "@/lib/project-files";
import type { FileOwner } from "@/lib/project-files";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { workspaceRecentlyPrepared } from "@/lib/session-workspace";
import type { Session } from "@/lib/types";

const logger = getLogger("maintenance.node-modules");

export const NODE_MODULES_MIN_AGE_MS = 24 * 60 * 60_000;
export const NODE_MODULES_PER_RUN = 3;
// runGit blocks the app, so it is kept short, and one that did not finish ends this run for its project.
const GIT_TIMEOUT_MS = 10_000;
/** Limits on what one project's trash can cost a run: the project's agents can put anything in it. */
export const TRASH_PER_PROJECT = 5;
const TRASH_ENTRIES_READ = 100;
/** Only what this module put into a trash folder is deleted from it. */
const TRASH_NAME = /^rf-node_modules-[A-Za-z0-9._-]+-[0-9a-f]{16}$/;

export interface SweepDeps {
  mode?: GitRuntimeMode;
  now?: number;
  remove?: typeof removeInProjectLater;
  gitTimeoutMs?: number;
}

/** Finished at least a day ago, with a worktree of its own, and nothing starting, running or paused in it. */
function eligible(session: Session | undefined, now: number): boolean {
  return Boolean(
    session &&
      session.worktreePath &&
      (session.status === "completed" || session.status === "failed") &&
      now - Date.parse(session.updatedAt) >= NODE_MODULES_MIN_AGE_MS &&
      !workspaceRecentlyPrepared(session.id) &&
      !hasLiveRuntimeForAppSession(session.id) &&
      !hasHostOwnedRuntimeForAppSession(session.id)
  );
}

/** The work between two deletions is synchronous; this lets the app serve requests in between. */
const yieldToApp = () => new Promise<void>((resolve) => setImmediate(resolve));

/** At most TRASH_PER_PROJECT names this module could have made, from the first TRASH_ENTRIES_READ entries. */
function trashNames(trash: string): string[] {
  const directory = opendirSync(trash);
  const names: string[] = [];
  try {
    for (let read = 0; read < TRASH_ENTRIES_READ && names.length < TRASH_PER_PROJECT; read += 1) {
      const entry = directory.readSync();
      if (!entry) break;
      if (TRASH_NAME.test(entry.name)) names.push(entry.name);
    }
  } finally {
    directory.closeSync();
  }
  return names;
}

/** Deletes what an earlier run renamed away, one folder at a time. */
export async function emptyTrash(deps: SweepDeps = {}): Promise<number> {
  const remove = deps.remove ?? removeInProjectLater;
  const codeRoot = getSystemSettings().sourceCodeRoot;
  let removed = 0;
  for (const project of listAllProjects()) {
    const trash = join(codeRoot, project.id, "trash");
    if (!existsSync(trash)) continue;
    try {
      const owner = ensureProjectUnixIdentity(project.id);
      if (statProjectFiles(owner, [trash])[0]?.kind !== "directory") {
        logger.warn("trash is not a folder", { projectId: project.id });
        continue;
      }
      for (const name of trashNames(trash)) {
        await yieldToApp();
        const target = join(trash, name);
        const found = statProjectFiles(owner, [target])[0];
        // A rename keeps the folder's time, so what this module moved here is still at least a day old.
        if (found?.kind !== "directory" || (deps.now ?? Date.now()) - found.mtimeMs < NODE_MODULES_MIN_AGE_MS) continue;
        try {
          await remove(owner, trash, target);
          removed += 1;
        } catch (error) {
          logger.warn("trash removal failed, retried next run", { projectId: project.id, error: serializeError(error) });
        }
      }
    } catch (error) {
      logger.error("trash could not be emptied", { projectId: project.id, error: serializeError(error) });
    }
  }
  return removed;
}

/**
 * Moves one worktree's `node_modules` into the trash; returns where to, or `undefined` when it is kept. `gitStuck` is
 * called when git did not finish.
 */
function moveAway(session: Session, owner: FileOwner, deps: SweepDeps, gitStuck: () => void): string | undefined {
  const now = deps.now ?? Date.now();
  const projectRoot = join(getSystemSettings().sourceCodeRoot, session.projectId);
  const worktree = sessionWorktreePath(getSystemSettings().sourceCodeRoot, session.projectId, session.id);
  const modules = join(worktree, "node_modules");
  const [project, worktrees, folder, found, lock, gitFile] = statProjectFiles(owner, [
    projectRoot,
    join(worktree, ".."),
    worktree,
    modules,
    join(worktree, "package-lock.json"),
    join(worktree, ".git")
  ]);
  // Without a lockfile a later start would not reinstall; without the worktree's .git file, git would answer for another
  // repository. Anything that is not exactly this is kept.
  if (project?.kind !== "directory" || worktrees?.kind !== "directory" || folder?.kind !== "directory" || found?.kind !== "directory" || lock?.kind !== "file" || gitFile?.kind !== "file") {
    return undefined;
  }
  if (now - found.mtimeMs < NODE_MODULES_MIN_AGE_MS) {
    return undefined;
  }
  const tracked = runGit({
    projectId: session.projectId,
    cwd: worktree,
    args: ["ls-files", "-z", "--", "node_modules"],
    timeoutMs: deps.gitTimeoutMs ?? GIT_TIMEOUT_MS,
    mode: deps.mode
  });
  if (!tracked.ok || tracked.value.stdout !== "") {
    if (!tracked.ok && !tracked.completed) gitStuck();
    logger.info("node_modules kept", { projectId: session.projectId, sessionId: session.id, reason: tracked.ok ? "tracked files" : "git failed" });
    return undefined;
  }

  const trash = join(projectRoot, "trash");
  makeProjectDirectory(owner, trash);
  if (statProjectFiles(owner, [trash])[0]?.kind !== "directory") {
    return undefined;
  }
  const destination = join(trash, `rf-node_modules-${session.id}-${randomBytes(8).toString("hex")}`);
  // Checked again, with nothing awaited until the rename: the work above takes time.
  if (!eligible(getSessionById(session.id), now)) {
    return undefined;
  }
  renameInProject(owner, projectRoot, modules, destination);
  return statProjectFiles(owner, [destination])[0]?.kind === "directory" ? destination : undefined;
}

/** Removes `node_modules` from at most NODE_MODULES_PER_RUN finished worktrees, one deletion at a time. */
export async function sweepNodeModules(deps: SweepDeps = {}): Promise<string[]> {
  const remove = deps.remove ?? removeInProjectLater;
  const removed: string[] = [];
  let moved = 0;
  const codeRoot = getSystemSettings().sourceCodeRoot;
  for (const project of listAllProjects()) {
    let stuck = false;
    for (const listed of listSessionsForProject(project.id)) {
      if (stuck) break;
      if (moved >= NODE_MODULES_PER_RUN) return removed;
      // Read again: earlier deletions in this run were awaited.
      const session = getSessionById(listed.id);
      if (!session || !eligible(session, deps.now ?? Date.now())) continue;
      // Most finished sessions no longer have a worktree: a cheap look before any work as the project's user. It only
      // ever skips; what may be deleted is decided in moveAway.
      if (!existsSync(join(sessionWorktreePath(codeRoot, session.projectId, session.id), "node_modules"))) continue;
      await yieldToApp();
      const context = { projectId: session.projectId, sessionId: session.id };
      try {
        const owner = ensureProjectUnixIdentity(session.projectId);
        const destination = moveAway(session, owner, deps, () => {
          stuck = true;
        });
        if (!destination) continue;
        moved += 1;
        await remove(owner, join(destination, ".."), destination);
        removed.push(session.id);
        logger.info("node_modules removed", context);
      } catch (error) {
        logger.warn("node_modules not removed", { ...context, error: serializeError(error) });
      }
    }
  }
  return removed;
}
