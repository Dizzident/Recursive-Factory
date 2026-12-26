/**
 * Removes what a deleted project leaves on the server: its conversations, their database rows and logs, its agent home
 * (with its Claude login), its code folder when "Delete repositories" was checked (otherwise closed to root and kept),
 * and its Linux user and group. The work is described by a `ProjectCleanup` record written with the deletion, so a step
 * that fails is tried again (at boot and by a scheduler job). Every step can run twice.
 *
 * The user goes last: while it exists no other project's user can get its uid and reach folders still being removed.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { getHostClient, HostRequestError } from "@/lib/agent-host/client";
import { isLiveState } from "@/lib/agent-host/protocol";
import { endAuthTerminalSessionsForProject } from "@/lib/claude/auth-terminal-store";
import { hasProjectJobs } from "@/lib/claude/background-jobs";
import { forgetProjectLogin } from "@/lib/claude/one-shot-login";
import { resolveRuntimeSessionsRoot } from "@/lib/claude/runtime-session-log";
import { deleteRuntimeSession, listRuntimeSessionsForProject } from "@/lib/claude/runtime-session-repo";
import { destroyRuntimeManager } from "@/lib/claude/session-store";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { deleteProjectCleanup, getProjectCleanup, getSystemSettings, listProjectCleanups, saveProjectCleanup } from "@/lib/mock-db";
import { closeProjectFolder, FolderHandOverRefused, removeProjectFolder, resolveProjectUnixIdentity, SYSTEM_COMMAND_ENV } from "@/lib/project-user-runtime";
import { resolveUserHomeRoot } from "@/lib/runtime-paths";
import type { ProjectCleanup, ProjectCleanupStep } from "@/lib/types";

const logger = getLogger("project-cleanup");

/** What tests replace: the host's commands for users and groups, and whether there are project users at all. */
export interface ProjectCleanupDeps {
  isRoot?: boolean;
  run?: (command: "getent" | "userdel" | "groupdel", args: string[]) => { status: number | null; stdout: string };
}

const globalCleanup = globalThis as typeof globalThis & { __rfProjectCleanupsRunning?: Set<string>; __rfProjectCleanupDeps?: ProjectCleanupDeps };
const running = (globalCleanup.__rfProjectCleanupsRunning ??= new Set<string>());

export function setProjectCleanupDepsForTests(deps: ProjectCleanupDeps | undefined): void {
  globalCleanup.__rfProjectCleanupDeps = deps;
}

const hasProjectUsers = () => globalCleanup.__rfProjectCleanupDeps?.isRoot ?? process.getuid?.() === 0;

function system(command: "getent" | "userdel" | "groupdel", args: string[]): { status: number | null; stdout: string } {
  const fake = globalCleanup.__rfProjectCleanupDeps?.run;
  if (fake) return fake(command, args);
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 60_000, env: SYSTEM_COMMAND_ENV });
  return { status: result.status, stdout: result.stdout || "" };
}

/** The record of a project's server artifacts, from the roots and the user in force now. */
export function planProjectCleanup(projectId: string, removeCode: boolean): ProjectCleanup {
  const identity = resolveProjectUnixIdentity(projectId);
  const settings = getSystemSettings();
  const codeRoot = resolve(settings.sourceCodeRoot);
  return {
    projectId,
    username: identity.username,
    uid: identity.uid,
    gid: identity.gid,
    homeRoot: resolve(resolveUserHomeRoot()),
    homePath: identity.homeDir,
    codeRoot,
    codePath: join(codeRoot, projectId),
    runtimeRoot: resolve(resolveRuntimeSessionsRoot(settings.runtimeDataRoot)),
    removeCode,
    done: [],
    createdAt: new Date().toISOString()
  };
}

/** What exists before a project is set up, so that rolling the setup back leaves it alone. */
export function existingProjectArtifacts(projectId: string): NonNullable<ProjectCleanup["leave"]> {
  const planned = planProjectCleanup(projectId, true);
  return {
    home: Boolean(lstatSync(planned.homePath, { throwIfNoEntry: false })),
    code: Boolean(lstatSync(planned.codePath, { throwIfNoEntry: false })),
    user: hasProjectUsers() && system("getent", ["passwd", planned.username]).status === 0
  };
}

/** Every derived path must be exactly where the configuration in force puts it. */
function assertExpectedPaths(cleanup: ProjectCleanup): void {
  const settings = getSystemSettings();
  const expected =
    /^p-[a-z0-9_-]+$/.test(cleanup.projectId) &&
    /^rf-[a-z0-9_-]+$/.test(cleanup.username) &&
    cleanup.homeRoot === resolve(resolveUserHomeRoot()) &&
    cleanup.homePath === join(cleanup.homeRoot, cleanup.username) &&
    cleanup.codeRoot === resolve(settings.sourceCodeRoot) &&
    cleanup.codePath === join(cleanup.codeRoot, cleanup.projectId) &&
    cleanup.runtimeRoot === resolve(resolveRuntimeSessionsRoot(settings.runtimeDataRoot));
  if (!expected) throw new Error("A recorded path or user name is not where the current configuration puts it.");
}

async function stopConversations(projectId: string): Promise<void> {
  for (const row of listRuntimeSessionsForProject(projectId)) {
    destroyRuntimeManager(row.runtimeSessionId);
    // Every row is told to stop: a start sent just before the deletion may not be recorded as hosted yet. Only a
    // conversation known to be live must be confirmed; for the others a host that cannot answer is not waited for.
    const mustConfirm = row.hostOwned && (isLiveState(row.hostState) || row.hostState === "paused");
    try {
      await getHostClient().request({ op: "stop", runtimeSessionId: row.runtimeSessionId });
    } catch (error) {
      if (mustConfirm && !(error instanceof HostRequestError && error.hostCode === "not_found")) throw error;
    }
  }
  await endAuthTerminalSessionsForProject(projectId);
}

/**
 * The project's conversation rows and log folders. A log folder lies under the data root, where only root writes, and
 * holds flat files: each is unlinked and the folder removed, with nothing followed and nothing recursive.
 */
function removeConversationLogs(cleanup: ProjectCleanup): void {
  const rootStat = lstatSync(cleanup.runtimeRoot, { throwIfNoEntry: false });
  if (rootStat && !rootStat.isDirectory()) throw new Error("The conversation log root is not a real folder.");
  for (const row of listRuntimeSessionsForProject(cleanup.projectId)) {
    const folder = resolve(row.snapshotDir);
    if (folder !== join(cleanup.runtimeRoot, basename(row.runtimeSessionId))) throw new Error(`A conversation log folder is outside the data root: ${folder}`);
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      for (const name of readdirSync(folder)) unlinkSync(join(folder, name));
      rmdirSync(folder);
    } else if (stat) {
      unlinkSync(folder);
    }
    deleteRuntimeSession(row.runtimeSessionId);
  }
}

/** Removes the user and group only when they are the recorded ones; absent is done. */
function removeUser(cleanup: ProjectCleanup): void {
  if (!hasProjectUsers()) return;
  const entry = (database: "passwd" | "group") => {
    const found = system("getent", [database, cleanup.username]);
    // 2 is getent's "no such entry"; any other failure says nothing about whether it exists.
    if (found.status === 2) return undefined;
    if (found.status !== 0) throw new Error(`getent ${database} failed (${found.status}).`);
    return found.stdout.trim().split(":");
  };
  const user = entry("passwd");
  if (user) {
    if (user[0] !== cleanup.username || Number(user[2]) !== cleanup.uid) throw new Error(`Refused: the user ${cleanup.username} does not have the recorded uid.`);
    const removed = system("userdel", [cleanup.username]);
    if (removed.status !== 0) throw new Error(`userdel failed (${removed.status}); a process of the user may still be running.`);
  }
  const group = entry("group");
  if (group) {
    if (group[0] !== cleanup.username || Number(group[2]) !== cleanup.gid) throw new Error(`Refused: the group ${cleanup.username} does not have the recorded gid.`);
    const removed = system("groupdel", [cleanup.username]);
    if (removed.status !== 0) throw new Error(`groupdel failed (${removed.status}).`);
  }
}

const STEPS: Array<[ProjectCleanupStep, (cleanup: ProjectCleanup) => void | Promise<void>]> = [
  ["logs", removeConversationLogs],
  [
    "home",
    async (cleanup) => {
      if (!cleanup.leave?.home) await removeProjectFolder(cleanup, cleanup.homeRoot, cleanup.homePath);
      forgetProjectLogin(cleanup.projectId);
    }
  ],
  [
    "code",
    async (cleanup) => {
      if (cleanup.leave?.code) return;
      if (cleanup.removeCode) await removeProjectFolder(cleanup, cleanup.codeRoot, cleanup.codePath);
      else closeProjectFolder(cleanup.codeRoot, cleanup.codePath);
    }
  ],
  [
    "user",
    (cleanup) => {
      if (!cleanup.leave?.user) removeUser(cleanup);
    }
  ]
];

/**
 * Runs what is left of one project's cleanup. "refused" means a folder was left because of a hard link (tried again too); "pending" means a step failed, a background job of the project is still
 * queued or running, or another run of this cleanup is under way; it is tried again later.
 */
export async function runProjectCleanup(projectId: string): Promise<"done" | "pending" | "refused"> {
  if (running.has(projectId)) return "pending";
  running.add(projectId);
  let step: ProjectCleanupStep = "conversations";
  try {
    let cleanup = getProjectCleanup(projectId);
    if (!cleanup || cleanup.complete) return "done";
    const finish = (name: ProjectCleanupStep) => {
      cleanup = { ...cleanup!, done: [...new Set([...cleanup!.done, name])] };
      saveProjectCleanup(cleanup);
      logger.info("cleanup step done", { projectId, step: name });
    };
    assertExpectedPaths(cleanup);
    // Every time, not only the first: a conversation can have started again since.
    await stopConversations(projectId);
    finish("conversations");
    if (hasProjectJobs(projectId)) {
      logger.info("cleanup waits for the project's background jobs", { projectId });
      return "pending";
    }
    cleanup = { ...cleanup, sealed: true };
    saveProjectCleanup(cleanup);
    let failed = false;
    let refused = false;
    for (const [name, run] of STEPS) {
      step = name;
      if (cleanup.done.includes(name)) continue;
      // One step that fails does not hold up the others, but the user stays while its folders do.
      if (name === "user" && !(cleanup.done.includes("home") && cleanup.done.includes("code"))) continue;
      try {
        await run(cleanup);
        finish(name);
      } catch (error) {
        failed = true;
        refused ||= error instanceof FolderHandOverRefused;
        logger.error("cleanup step failed", { projectId, step, error: serializeError(error) });
      }
    }
    if (failed) return refused ? "refused" : "pending";
    // A kept code folder keeps its id reserved; with none there, nothing is left to remember.
    if (!cleanup.removeCode && lstatSync(cleanup.codePath, { throwIfNoEntry: false })) saveProjectCleanup({ ...cleanup, complete: true });
    else deleteProjectCleanup(projectId);
    logger.info("project cleanup done", { projectId, codeKept: !cleanup.removeCode });
    return "done";
  } catch (error) {
    logger.error("cleanup step failed", { projectId, step, error: serializeError(error) });
    return "pending";
  } finally {
    running.delete(projectId);
  }
}

/** At boot and from the scheduler: every cleanup that is not complete. */
export async function runPendingProjectCleanups(): Promise<{ done: number; pending: number }> {
  const result = { done: 0, pending: 0 };
  for (const cleanup of listProjectCleanups()) {
    if (!cleanup.complete) result[(await runProjectCleanup(cleanup.projectId)) === "done" ? "done" : "pending"] += 1;
  }
  return result;
}
