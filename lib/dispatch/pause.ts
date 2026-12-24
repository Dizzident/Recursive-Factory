import { readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { emitDispatchEvent } from "@/lib/dispatch/events";

/**
 * A pause of new work for one project, set on the Autonomy page by an administrator or a power user of the project (2026-12-23: the owner paused the factory to finish the
 * branches in progress and clean up the repository). While paused, the dispatcher plans no new batch, starts no
 * approved session and acts on no approved dispatch decision. Work already under way is not touched: a session that is
 * sent back, handed back by the merge step or recovered after a restart resumes as before, so it can finish.
 */
export interface DispatchPause {
  since: string;
  reason: string;
  byUserId?: string;
}

const key = (projectId: string) => `dispatch_paused:${projectId}`;

export function getDispatchPause(projectId: string): DispatchPause | undefined {
  const raw = readMetadataValue(key(projectId));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<DispatchPause> | null;
    // Fail closed: a stored value that cannot be read still pauses.
    return parsed && typeof parsed.since === "string" ? (parsed as DispatchPause) : { since: "", reason: "A pause is stored but could not be read." };
  } catch {
    return { since: "", reason: "A pause is stored but could not be read." };
  }
}

export function isDispatchPaused(projectId: string): boolean {
  return Boolean(getDispatchPause(projectId));
}

export function pauseDispatch(projectId: string, reason: string, byUserId?: string, now: Date = new Date()): DispatchPause {
  const pause: DispatchPause = { since: now.toISOString(), reason, byUserId };
  writeMetadataValue(key(projectId), JSON.stringify(pause));
  return pause;
}

/** Ends the pause and looks at the queue at once. */
export function resumeDispatch(projectId: string): void {
  writeMetadataValue(key(projectId), "");
  emitDispatchEvent(projectId, "settings_changed");
}

export const PAUSED_WAIT_REASON = "New work is paused for this project; it starts when the pause ends.";
