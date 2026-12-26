import { newTaskHoldKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { emitDispatchEvent } from "@/lib/dispatch/events";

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

export function isDispatchPaused(projectId: string): boolean {
  return Boolean(getDispatchPause(projectId));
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
  return switchOn(newTaskHoldKey(projectId), reason, byUserId, now);
}

export function releaseNewTasks(projectId: string): void {
  switchOff(projectId, newTaskHoldKey(projectId));
}

export const PAUSED_WAIT_REASON = "New work is paused for this project; it starts when the pause ends.";
export const NEW_TASKS_HELD_REASON = "New tasks are on hold for this project; they stay queued until the hold ends.";
