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

export function sessionStatusLabel(status: Session["status"]): string {
  return SESSION_STATUS_LABELS[status];
}
