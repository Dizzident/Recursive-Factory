// The app's side of the private temp folders: only the app knows whether an app session ended, only the host can reach
// the folders (another container). Run by each reconcile pass with a reachable host that is not draining.
import type { HostClient } from "@/lib/agent-host/client";
import type { HostSessionInfo, HostTempFolder } from "@/lib/agent-host/protocol";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById } from "@/lib/mock-db";

const logger = getLogger("agent-host.temp-cleanup");

/** A session without a row counts as gone only after reads found none for this long, without a break. */
export const MISSING_SESSION_GRACE_MS = 10 * 60 * 1000;
/** Reads further apart than this are a break: the wait starts again. */
export const MISSING_SESSION_MAX_GAP_MS = 2 * 60 * 1000;

const missing = new Map<string, { since: number; seen: number }>();

export function resetTempCleanupForTests(): void {
  missing.clear();
}

/** Whether the app session of this folder ended, or has had no row for the whole grace period. Throws on a read error. */
function sessionEnded(folder: HostTempFolder, key: string, now: number): boolean {
  let session: ReturnType<typeof getSessionById>;
  try {
    session = getSessionById(folder.appSessionId);
  } catch (error) {
    missing.delete(key);
    throw error;
  }
  if (session) {
    missing.delete(key);
    return (session.status === "completed" || session.status === "failed") && session.projectId === folder.projectId;
  }
  const known = missing.get(key);
  const since = known && now - known.seen <= MISSING_SESSION_MAX_GAP_MS ? known.since : now;
  missing.set(key, { since, seen: now });
  return now - since >= MISSING_SESSION_GRACE_MS;
}

/**
 * Asks the host to remove the temp folders of conversations that have exited and whose app session ended. Everything else
 * keeps its folder. No conversation is stopped here. Never throws.
 */
export async function cleanUpTempFolders(client: HostClient, status: { sessions: HostSessionInfo[]; tempFolders?: HostTempFolder[] }, now: Date = new Date()): Promise<void> {
  try {
    const states = new Map(status.sessions.map((info) => [info.runtimeSessionId, info.state]));
    const folders = new Map((status.tempFolders ?? []).map((folder) => [JSON.stringify([folder.runtimeSessionId, folder.appSessionId, folder.projectId]), folder]));
    for (const key of missing.keys()) {
      if (!folders.has(key)) missing.delete(key);
    }
    for (const [key, folder] of folders) {
      const { runtimeSessionId, projectId, appSessionId } = folder;
      try {
        if (states.get(runtimeSessionId) !== "exited") {
          missing.delete(key);
          continue;
        }
        if (!sessionEnded(folder, key, now.getTime())) continue;
        await client.removeTemp(runtimeSessionId, projectId);
      } catch (error) {
        logger.warn("temp folder kept", { runtimeSessionId, projectId, sessionId: appSessionId, error: serializeError(error) });
      }
    }
  } catch (error) {
    logger.error("temp folder cleanup failed", { error: serializeError(error) });
  }
}
