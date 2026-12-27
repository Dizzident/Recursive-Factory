import type { Session } from "@/lib/types";

/** The one place that says how each session status is worded on screen. Type-only imports: safe for client and server code. */
export const SESSION_STATUS_LABELS: Record<Session["status"], string> = {
  refining: "Refining",
  approved: "Awaiting approval",
  executing: "Executing",
  completed: "Completed",
  failed: "Failed"
};

export const INTEGRATION_STATUS_LABELS: Record<NonNullable<Session["integrationState"]>["status"], string> = {
  queued: "Queued",
  merging: "Merging and checking",
  merged: "Merged",
  conflict: "Conflict, sent back to the agent",
  checks_failed: "Checks failed, sent back to the agent",
  changes_requested: "Changes requested, sent back to the agent",
  awaiting_review: "Waiting for your decision",
  escalated: "Needs a person"
};

/** A duration in plain words: "42 s", "3 min 5 s". */
export function formatSeconds(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export function sessionStatusLabel(status: Session["status"]): string {
  return SESSION_STATUS_LABELS[status];
}

/** A plan the app closed before it started is "Closed", not "Failed". */
export const CLOSED_LABEL = "Closed";

/** A rejection or a Stop is not an error: stored as failed, not worded so. Counts differ (docs/decisions/0055-session-end-reason.md). */
export const END_LABELS: Record<NonNullable<Session["endReason"]>, string> = {
  rejected: "Rejected",
  stopped: "Stopped"
};

/** The banner's sentence. It names nobody: showing who acted has not been accepted. */
export const END_SENTENCES: Record<NonNullable<Session["endReason"]>, string> = {
  rejected: "Its plan was rejected.",
  stopped: "It was stopped."
};

/** The session page header's line, for the same two. */
export const END_STEP_SENTENCES: Record<NonNullable<Session["endReason"]>, string> = {
  rejected: "No step in progress: the plan was rejected.",
  stopped: "No step in progress: the session was stopped."
};

/** The answer after a Stop, by the state the session was in before it. */
export const STOPPED_OUTCOME = "Stopped; the session shows as Stopped and nothing was published.";
export const STOP_ALREADY_FAILED_OUTCOME = "This session had already ended as failed; nothing new was published.";
export const STOP_CLOSED_OUTCOME = "This session is closed; nothing was changed.";
export const STOP_COMPLETED_OUTCOME = "This session had already completed; nothing was changed.";

/** The reason to show: only for a failed session the app did not close, and only a known value. */
export function shownEndReason(session: Pick<Session, "status" | "closedReason" | "endReason">): Session["endReason"] {
  if (session.status !== "failed" || session.closedReason || !session.endReason) return undefined;
  return Object.hasOwn(END_LABELS, session.endReason) ? session.endReason : undefined;
}

export function sessionLabel(session: Pick<Session, "status" | "closedReason" | "endReason">): string {
  if (session.closedReason) return CLOSED_LABEL;
  const ended = shownEndReason(session);
  return ended ? END_LABELS[ended] : sessionStatusLabel(session.status);
}

/** What a person reads about a closed plan. Past tense: it stays true after the tasks are picked up again. */
export const CLOSED_SENTENCES: Record<NonNullable<Session["closedReason"]>, string> = {
  gave_way: "This plan had not started. It made way for more urgent work, and its tasks were put back in the queue.",
  split: "This plan touched too many parts of the code, so its tasks were sent back to be planned separately."
};

/** How every reply starts to a saved answer that the app could not carry out in full (answerIntegrationReview, answerMainDoor). */
export const NOT_FINISHED_START = "Your answer is saved, but the app could not finish carrying it out";
/** The reply when the answer was saved and what it asks for then failed (answerDecision). */
export const CONTINUE_FAILED_OUTCOME = "The answer was recorded, but continuing failed. See the logs.";
