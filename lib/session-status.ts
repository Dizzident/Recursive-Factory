import type { Session } from "@/lib/types";

/** The one place that says how each session status is worded on screen. Type-only imports: safe for client and server code. */
export const SESSION_STATUS_LABELS: Record<Session["status"], string> = {
  pending_input: "Pending input",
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

export function sessionLabel(session: Pick<Session, "status" | "closedReason">): string {
  return session.closedReason ? CLOSED_LABEL : sessionStatusLabel(session.status);
}

/** What a person reads about a closed plan. Past tense: it stays true after the tasks are picked up again. */
export const CLOSED_SENTENCES: Record<NonNullable<Session["closedReason"]>, string> = {
  gave_way: "This plan had not started. It made way for more urgent work, and its tasks were put back in the queue.",
  split: "This plan touched too many parts of the code, so its tasks were sent back to be planned separately."
};
