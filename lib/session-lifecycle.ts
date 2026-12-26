import { releaseHostConversations } from "@/lib/agent-host/release";
import { dropPermissionRequestsForAppSession } from "@/lib/claude/permission-requests";
import { scheduleSessionReflection } from "@/lib/claude/session-reflection";
import { carryAgentQuestions, carryRequestOfTurn, reportUnansweredEscalations } from "@/lib/autonomy/carried-escalations";
import { onSessionAccepted, onSessionFailed } from "@/lib/autonomy/dispatcher";
import { raiseSessionHeldFiles } from "@/lib/held-files-decision";
import { pushSessionWork, transitionSessionStatus } from "@/lib/mock-db";
import { activateInstructionCandidates } from "@/lib/playbooks/builder-instructions";
import { enqueueIntegration } from "@/lib/integration";
import { cleanupSessionWorktree } from "@/lib/session-workspace";
import type { Session } from "@/lib/types";
import { emitWorkflowSignal } from "@/lib/workflows/signals";

/**
 * Changes a session's status and runs the Session End hook: entering `completed` or `failed`
 * queues the agent's reflection in the background (spec "Session Hooks and Pipeline").
 * Use this instead of calling transitionSessionStatus directly from routes and actions.
 */
export function transitionSession(
  sessionId: string,
  status: Session["status"],
  options?: { errorSummary?: string; actorUserId?: string; endReason?: Session["endReason"]; /** The answered question that completes the session. */ decisionId?: string }
): Session | undefined {
  const updated = transitionSessionStatus(sessionId, status, options);
  // Instruction versions the owners accepted with this work take effect now.
  if (updated && status === "completed") {
    activateInstructionCandidates(sessionId);
  }
  if (updated && status === "completed" && options?.actorUserId) {
    // Completing a session publishes its branch for review (never the default branch).
    raiseSessionHeldFiles(sessionId, pushSessionWork(sessionId, options.actorUserId));
  }
  if (updated && (status === "completed" || status === "failed")) {
    scheduleSessionReflection(sessionId);
    dropPermissionRequestsForAppSession(sessionId);
    releaseHostConversations(sessionId);
    // The branch is kept; the session's own checkout goes once its work is published (or the session failed).
    cleanupSessionWorktree(sessionId);
  }
  if (updated && (status === "completed" || status === "failed")) {
    carryRequestOfTurn(sessionId);
    // An answer that completed it has kept what it did not show already (`settleOtherQuestions`).
    if (!options?.decisionId) carryAgentQuestions(sessionId);
  }
  // Accepted work is combined with the other accepted sessions' work, one branch at a time, in rf/integration.
  const queued = Boolean(updated) && status === "completed" && enqueueIntegration(sessionId);
  // Owners asked for a person and nobody was asked: the review of the merge holds the work for it. Without a merge, and
  // for a session that failed or was stopped, nothing later asks, so a person is told now.
  if (updated && (status === "failed" || (status === "completed" && !queued))) {
    reportUnansweredEscalations(sessionId);
  }
  // Improvement tasks the autopilot dispatched to this session follow its outcome.
  if (updated && status === "completed") {
    onSessionAccepted(sessionId);
  } else if (updated && status === "failed") {
    onSessionFailed(sessionId);
  }
  if (updated) {
    emitWorkflowSignal({ kind: "session_changed", projectId: updated.projectId, sessionId });
  }
  return updated;
}
