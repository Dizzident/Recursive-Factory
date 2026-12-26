import { hasHostOwnedRuntimeForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import type { Session } from "@/lib/types";

/** A session that went quiet this recently may be a person opening it right now; leave it alone for a moment. */
const RESUME_GRACE_MS = Number(process.env.RF_AUTOPILOT_RESUME_GRACE_MS || "60000");

export type ExecutingSessionState = "live" | "held_by_host" | "idle_after_success" | "just_quiet" | "interrupted";

/**
 * What an executing session is doing; undefined for any other status. Recovery resumes only `interrupted` ones, and the
 * sessions collector counts only those as stalled, so a report and recovery agree.
 */
export function executingSessionState(session: Session, now: Date): ExecutingSessionState | undefined {
  if (session.status !== "executing") {
    return undefined;
  }
  if (hasLiveRuntimeForAppSession(session.id)) {
    return "live";
  }
  // Conversations the agent host owns are never interrupted by an app restart, and one it paused for an update is
  // resumed by the update flow: recovering it too would resume the same conversation twice.
  if (hasHostOwnedRuntimeForAppSession(session.id)) {
    return "held_by_host";
  }
  // An idle agent whose process went away (idle timeout) finished its turn: that is finished work, not an interruption.
  if (session.agentTurn?.state === "idle" && session.agentTurn.subtype === "success") {
    return "idle_after_success";
  }
  if (now.getTime() - Date.parse(session.updatedAt) < RESUME_GRACE_MS) {
    return "just_quiet";
  }
  return "interrupted";
}
