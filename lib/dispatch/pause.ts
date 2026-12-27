import { findDecisionByKey, getImprovementTask, holdsBeforeRollbackKey, improvementTaskProjectId, listImprovementTasks, listSessionsForProject, newTaskHoldKey, patchImprovementTask, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { emitDispatchEvent } from "@/lib/dispatch/events";
import { isUpdateQuiesced } from "@/lib/host-updater/quiesce";
import type { ImprovementTask } from "@/lib/types";

/**
 * Two switches of one project, set on the Autonomy page by an administrator of the project. Work already under way is
 * touched by neither: a session that is sent back, handed back by the merge step or recovered after a restart resumes
 * as before, so it can finish.
 *
 * - **Pause** (2026-12-23: the owner paused the factory to finish the branches in progress and clean up the
 *   repository): the dispatcher plans no new batch, starts no approved session and acts on no approved dispatch decision.
 * - **Hold new tasks** (2026-12-26): no queued task is planned, whenever it was filed and whoever asks for it. Sessions
 *   whose plan exists carry on and start. It replaces a hold written on each task, which missed tasks filed later.
 */
export interface DispatchPause {
  since: string;
  reason: string;
  byUserId?: string;
}

const pauseKey = (projectId: string) => `dispatch_paused:${projectId}`;

/** Fail closed: a stored value that cannot be read still counts as switched on. */
function readSwitch(key: string, unreadable: string): DispatchPause | undefined {
  const raw = readMetadataValue(key);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<DispatchPause> | null;
    return parsed && typeof parsed.since === "string" ? (parsed as DispatchPause) : { since: "", reason: unreadable };
  } catch {
    return { since: "", reason: unreadable };
  }
}

function switchOn(key: string, reason: string, byUserId: string | undefined, now: Date): DispatchPause {
  const value: DispatchPause = { since: now.toISOString(), reason, byUserId };
  writeMetadataValue(key, JSON.stringify(value));
  return value;
}

/** Switches off and looks at the queue at once. */
function switchOff(projectId: string, key: string): void {
  writeMetadataValue(key, "");
  emitDispatchEvent(projectId, "settings_changed");
}

export function getDispatchPause(projectId: string): DispatchPause | undefined {
  return readSwitch(pauseKey(projectId), "A pause is stored but could not be read.");
}

/** Also true, for every project, while the host updater asks the app to start nothing new (lib/host-updater/quiesce.ts). */
export function isDispatchPaused(projectId: string): boolean {
  return Boolean(getDispatchPause(projectId)) || isUpdateQuiesced();
}

export function pauseDispatch(projectId: string, reason: string, byUserId?: string, now: Date = new Date()): DispatchPause {
  return switchOn(pauseKey(projectId), reason, byUserId, now);
}

export function resumeDispatch(projectId: string): void {
  switchOff(projectId, pauseKey(projectId));
}

export function getNewTaskHold(projectId: string): DispatchPause | undefined {
  return readSwitch(newTaskHoldKey(projectId), "A hold is stored but could not be read.");
}

export function areNewTasksHeld(projectId: string): boolean {
  return Boolean(getNewTaskHold(projectId));
}

export function holdNewTasks(projectId: string, reason: string, byUserId?: string, now: Date = new Date()): DispatchPause {
  // The tasks keep the holds of `holdTasksForRollback`: setting the switch again does not call a rollback off.
  const hold = switchOn(newTaskHoldKey(projectId), reason, byUserId, now);
  recordHold(projectId, byUserId, "Put new tasks on hold", "No queued task is planned until the hold is released.");
  return hold;
}

/** Written here and not in the page's action, so that a switch by a script is listed too. */
function recordHold(projectId: string, byUserId: string | undefined, summary: string, outcome: string): void {
  recordAutopilotEvent({ projectId, ruleId: "new_tasks_hold", kind: "recorded", summary, outcome, actor: byUserId });
}

export function releaseNewTasks(projectId: string, byUserId?: string): void {
  if (areNewTasksHeld(projectId)) recordHold(projectId, byUserId, "Released the hold on new tasks", "Queued tasks are planned again.");
  // First, so the queue looked at next has only the tasks' own holds.
  restoreHolds(projectId);
  switchOff(projectId, newTaskHoldKey(projectId));
}

/** Longer than any hold the app sets, so an earlier version neither starts the task nor shows a date that comes. */
export const ROLLBACK_HOLD_UNTIL = "9999-12-31T00:00:00.000Z";
type StoredHold = Pick<ImprovementTask, "holdUntil" | "holdReason">;

function readHolds(projectId: string): Record<string, StoredHold> {
  try {
    const stored = JSON.parse(readMetadataValue(holdsBeforeRollbackKey(projectId)) || "{}") as unknown;
    return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, StoredHold>) : {};
  } catch {
    return {};
  }
}

/** A task's hold now, or the one kept for it where that ends later. One that was ended meanwhile (no hold now) stays ended. */
const laterHold = (now: StoredHold, kept: StoredHold | undefined): StoredHold => {
  const later = now.holdUntil && kept?.holdUntil && kept.holdUntil > now.holdUntil ? kept : now;
  return { holdUntil: later.holdUntil, holdReason: later.holdReason };
};

const queuedOf = (projectId: string) => listImprovementTasks("queued").filter((task) => improvementTaskProjectId(task) === projectId);

export interface RollbackHold {
  /** Queued tasks that now carry the hold. */
  held: number;
  /** Queued tasks without it: one written at the same moment as another change. Zero, unless something is wrong. */
  missed: number;
  /** Tasks whose plan is still being written: an earlier version puts them back in the queue without a hold. */
  plansOpen: number;
}

/**
 * For the operator, before going back to a version without the switch, which would start the whole queue: writes the
 * switch as a hold on each queued task, which every version understands, and keeps the hold each had. The switch stays
 * set. Those holds come back only when the switch is released (`restoreHolds`), or a later one the app set meanwhile
 * (`keepUnderRollback`). Undefined while the switch is off.
 * Safe to run twice; `scripts/hold-for-rollback.mjs` runs it.
 */
export function holdTasksForRollback(projectId: string): RollbackHold | undefined {
  if (!areNewTasksHeld(projectId)) return undefined;
  const wanted = queuedOf(projectId).filter((task) => task.holdUntil !== ROLLBACK_HOLD_UNTIL);
  const kept = readHolds(projectId);
  // Stored before any task is changed, so an interrupted run loses no hold.
  writeMetadataValue(holdsBeforeRollbackKey(projectId), JSON.stringify({ ...kept, ...Object.fromEntries(wanted.map((task) => [task.id, laterHold(task, kept[task.id])])) }));
  // Not "failure", which an earlier Team Manager may end, nor "spend", which it reads as a budget that is used up.
  for (const task of wanted) patchImprovementTask(task.id, { holdUntil: ROLLBACK_HOLD_UNTIL, holdReason: "rejected_plan" });
  const after = queuedOf(projectId);
  const planned = new Set(after.filter((task) => task.dispatchState === "planning").map((task) => task.id));
  // As `releaseInterruptedPlans` tells them (lib/autonomy/dispatcher.ts): a plan that a person is asked about, or that may start, is done.
  const open = listSessionsForProject(projectId).filter((session) => (session.status === "refining" || session.status === "approved") && !session.autoStart && !findDecisionByKey(projectId, `plan:${session.id}`));
  for (const id of open.flatMap((session) => session.dispatchedTaskIds ?? [])) planned.add(id);
  const held = after.filter((task) => task.holdUntil === ROLLBACK_HOLD_UNTIL).length;
  return { held, missed: after.length - held, plansOpen: planned.size };
}

/** The hold a task has of its own: under the rollback's, the one kept for it. */
export function ownHold(projectId: string, task: Pick<ImprovementTask, "id" | "holdUntil" | "holdReason">): StoredHold {
  return task.holdUntil === ROLLBACK_HOLD_UNTIL ? (readHolds(projectId)[task.id] ?? {}) : { holdUntil: task.holdUntil, holdReason: task.holdReason };
}

/** A hold set on a task that carries the rollback's: kept beside it, when it ends later than the kept one, until the release. */
export function keepUnderRollback(projectId: string, taskId: string, hold: StoredHold): void {
  const kept = readHolds(projectId);
  if ((kept[taskId]?.holdUntil ?? "") < (hold.holdUntil ?? "")) writeMetadataValue(holdsBeforeRollbackKey(projectId), JSON.stringify({ ...kept, [taskId]: { holdUntil: hold.holdUntil, holdReason: hold.holdReason } }));
}

/**
 * Gives each task its own hold back. Where the rollback's was replaced meanwhile (an earlier version writes a shorter one
 * over it), the later of the two counts; where a hold was ended, it stays ended.
 */
function restoreHolds(projectId: string): void {
  if (!readMetadataValue(holdsBeforeRollbackKey(projectId))) return;
  for (const [id, hold] of Object.entries(readHolds(projectId))) {
    const task = getImprovementTask(id);
    if (task) patchImprovementTask(id, task.holdUntil === ROLLBACK_HOLD_UNTIL ? { holdUntil: hold.holdUntil, holdReason: hold.holdReason } : laterHold(task, hold));
  }
  writeMetadataValue(holdsBeforeRollbackKey(projectId), "");
}

export const PAUSED_WAIT_REASON = "New work is paused for this project; it starts when the pause ends.";
export const NEW_TASKS_HELD_REASON = "New tasks are on hold for this project; they stay queued until the hold ends.";
