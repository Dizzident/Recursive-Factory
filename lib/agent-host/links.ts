import { HostSessionLink } from "@/lib/agent-host/session-link";
import type { HostClient } from "@/lib/agent-host/client";
import { getRuntimeSessionById, listHostOwnedRuntimeSessions } from "@/lib/claude/runtime-session-repo";
import type { ClaudeRuntimeSessionRow } from "@/lib/claude/runtime-session-repo";
import { attachRuntimeRecorder } from "@/lib/claude/runtime-recorder";
import { attachRuntimeManager, getRuntimeManager } from "@/lib/claude/session-store";
import { getLogger, serializeError } from "@/lib/logging/logger";

const logger = getLogger("agent-host.links");

/**
 * The link of a conversation the host owns, created on demand: after a restart of the app the in-memory store is
 * empty, but the conversation (and its row, with the event cursor) is still there. The link follows the host from the
 * cursor and the recorder keeps the app's records up to date, with or without a browser.
 */
export function ensureLinkForRow(row: ClaudeRuntimeSessionRow, client?: HostClient): HostSessionLink {
  const existing = getRuntimeManager(row.runtimeSessionId);
  if (existing && !existing.manager.isClosed()) {
    return existing.manager;
  }
  const link = new HostSessionLink({
    runtimeSessionId: row.runtimeSessionId,
    appSessionId: row.appSessionId,
    projectId: row.projectId,
    snapshotDir: row.snapshotDir,
    client
  });
  attachRuntimeManager({ runtimeSessionId: row.runtimeSessionId, manager: link, started: row.started });
  attachRuntimeRecorder({ manager: link, runtimeSessionId: row.runtimeSessionId, appSessionId: row.appSessionId, projectId: row.projectId });
  return link;
}

export function getLinkForRuntimeSession(runtimeSessionId: string, client?: HostClient): HostSessionLink | undefined {
  const row = getRuntimeSessionById(runtimeSessionId);
  if (!row || !row.hostOwned) {
    return undefined;
  }
  return ensureLinkForRow(row, client);
}

/**
 * After an app restart: follow every conversation the host still owns, so the recorder keeps running (turn state,
 * cost, failures) without anyone opening the session. Unreachable host: nothing to follow yet; the reconcile loop
 * tries again.
 */
export async function reattachHostConversations(client?: HostClient): Promise<{ followed: number; lost: number }> {
  let followed = 0;
  let lost = 0;
  for (const row of listHostOwnedRuntimeSessions()) {
    const link = ensureLinkForRow(row, client);
    try {
      if (await link.reattach()) {
        followed += 1;
      } else {
        lost += 1;
      }
    } catch (error) {
      logger.warn("could not re-attach a conversation", { runtimeSessionId: row.runtimeSessionId, error: serializeError(error) });
      throw error;
    }
  }
  return { followed, lost };
}
