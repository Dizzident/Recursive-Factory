// The app's side of the private temp folders: only the app knows whether an app session ended, only the host can reach
// the folders (another container). Run by each reconcile pass with a reachable host that is not draining.
import type { HostClient } from "@/lib/agent-host/client";
import type { HostSessionInfo, HostTempFolder } from "@/lib/agent-host/protocol";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById } from "@/lib/mock-db";

const logger = getLogger("agent-host.temp-cleanup");

/** Folders already logged as having no session row: a pass runs every few seconds, one line per folder is enough. */
const loggedMissing = new Set<string>();

export function resetTempCleanupForTests(): void {
  loggedMissing.clear();
}

/**
 * Asks the host to remove the temp folders of conversations that have exited and whose app session's row says completed
 * or failed. Everything else keeps its folder, also when the row is missing or cannot be read; both are logged. No
 * conversation is stopped here. Never throws.
 */
export async function cleanUpTempFolders(client: HostClient, status: { sessions: HostSessionInfo[]; tempFolders?: HostTempFolder[] }): Promise<void> {
  try {
    const states = new Map(status.sessions.map((info) => [info.runtimeSessionId, info.state]));
    for (const { runtimeSessionId, projectId, appSessionId } of status.tempFolders ?? []) {
      const context = { runtimeSessionId, projectId, sessionId: appSessionId };
      try {
        if (states.get(runtimeSessionId) !== "exited") continue;
        const session = getSessionById(appSessionId);
        if (!session) {
          const key = JSON.stringify([runtimeSessionId, appSessionId, projectId]);
          if (!loggedMissing.has(key)) logger.warn("temp folder kept", { ...context, reason: "no session row" });
          loggedMissing.add(key);
          continue;
        }
        if ((session.status !== "completed" && session.status !== "failed") || session.projectId !== projectId) continue;
        await client.removeTemp(runtimeSessionId, projectId);
      } catch (error) {
        logger.warn("temp folder kept", { ...context, error: serializeError(error) });
      }
    }
  } catch (error) {
    logger.error("temp folder cleanup failed", { error: serializeError(error) });
  }
}
