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
