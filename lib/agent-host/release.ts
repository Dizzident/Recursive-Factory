import { getHostClient } from "@/lib/agent-host/client";
import { isLiveState } from "@/lib/agent-host/protocol";
import { listRuntimeSessionsForAppSession } from "@/lib/claude/runtime-session-repo";
import { getLogger, serializeError } from "@/lib/logging/logger";

const logger = getLogger("agent-host.release");

/**
 * Mark Completed (and failing) a session ends its conversation's process in the host: it would otherwise sit idle
 * until the inactivity timeout. Best effort and never blocks the caller: an unreachable host keeps the process until
 * the app's maintenance pass asks again. Opening the session later resumes the conversation (`claude --resume`).
 */
export function releaseHostConversations(appSessionId: string): void {
  let rows;
  try {
    rows = listRuntimeSessionsForAppSession(appSessionId).filter((row) => row.hostOwned && (isLiveState(row.hostState) || row.hostState === "paused"));
  } catch {
    return;
  }
  for (const row of rows) {
    getHostClient()
      .request({ op: "stop", runtimeSessionId: row.runtimeSessionId })
      .catch((error) => logger.warn("could not stop a finished conversation", { runtimeSessionId: row.runtimeSessionId, appSessionId, error: serializeError(error) }));
  }
}
