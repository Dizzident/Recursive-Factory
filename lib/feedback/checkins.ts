import { loadPolicy } from "@/lib/autonomy/policy-store";

/**
 * Whether the project's policy wants the "How is this going?" prompt. Feedback not tied to a project is governed by
 * the admin settings alone. Server only; "Report a problem" and submitting feedback do not depend on this.
 */
export function feedbackCheckinsEnabled(projectId?: string): boolean {
  return !projectId || loadPolicy(projectId).rules.notifications.feedbackCheckins;
}
