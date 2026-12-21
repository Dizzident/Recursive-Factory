import { scheduleSessionReflection } from "@/lib/claude/session-reflection";
import { pushSessionWork, transitionSessionStatus } from "@/lib/mock-db";
import type { Session } from "@/lib/types";

/**
 * Changes a session's status and runs the Session End hook: entering `completed` or `failed`
 * queues the agent's reflection in the background (spec "Session Hooks and Pipeline").
 * Use this instead of calling transitionSessionStatus directly from routes and actions.
 */
export function transitionSession(
  sessionId: string,
  status: Exclude<Session["status"], "pending_input">,
  options?: { errorSummary?: string; actorUserId?: string }
): Session | undefined {
  const updated = transitionSessionStatus(sessionId, status, options);
  if (updated && status === "completed" && options?.actorUserId) {
    // Completing a session publishes its branch for review (never the default branch).
    pushSessionWork(sessionId, options.actorUserId);
  }
  if (updated && (status === "completed" || status === "failed")) {
    scheduleSessionReflection(sessionId);
  }
  return updated;
}
