"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireRole, requireSessionUser } from "@/lib/auth";
import { claimFeedbackPrompt, submitFeedback } from "@/lib/feedback/service";
import { getLogger } from "@/lib/logging/logger";
import { getFeedback, updateFeedbackStatus } from "@/lib/mock-db";
import { FEEDBACK_STATUSES } from "@/lib/types";
import type { FeedbackStatus } from "@/lib/types";

const logger = getLogger("action.feedback");

export type FeedbackActionResult = { ok: boolean; message?: string };

/** Called by the browser after its own sampling said "show": the server enforces cooldown and never-twice. */
export async function claimFeedbackPromptAction(subjectType: string, subjectId: string, itemKey: string): Promise<{ show: boolean }> {
  let show = false;
  await runLoggedAction(logger, { route: "/feedback#claimPrompt" }, async (_log, setMeta) => {
    const actor = await requireSessionUser();
    const decision = claimFeedbackPrompt(actor, String(subjectType), String(subjectId), String(itemKey));
    show = decision.show;
    setMeta({ userId: actor.id, subjectType, show, reason: decision.show ? undefined : decision.reason });
  });
  return { show };
}

/** Anyone signed in may give feedback on what they can see; the subject is checked inside. */
export async function submitFeedbackAction(input: {
  subjectType: string;
  subjectId: string;
  rating: string;
  comment?: string;
  pagePath?: string;
}): Promise<FeedbackActionResult> {
  let result: FeedbackActionResult = { ok: false };
  await runLoggedAction(logger, { route: "/feedback#submit" }, async (_log, setMeta) => {
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id, subjectType: input?.subjectType, rating: input?.rating });
    const stored = submitFeedback(actor, {
      subjectType: String(input?.subjectType ?? ""),
      subjectId: String(input?.subjectId ?? ""),
      rating: String(input?.rating ?? ""),
      comment: typeof input?.comment === "string" ? input.comment : "",
      pagePath: typeof input?.pagePath === "string" ? input.pagePath : ""
    });
    if (stored.ok) {
      setMeta({ feedbackId: stored.feedback.id, projectId: stored.feedback.projectId });
      result = { ok: true };
    } else {
      result = { ok: false, message: stored.message };
    }
  });
  return result;
}

/** Admins browse and triage feedback by hand too. */
export async function updateFeedbackStatusAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/feedback#updateStatus" }, async (_log, setMeta) => {
    const actor = await requireRole(["admin"]);
    setMeta({ userId: actor.id });
    const feedbackId = String(formData.get("feedbackId") || "");
    const status = String(formData.get("status") || "");
    if (!getFeedback(feedbackId) || !(FEEDBACK_STATUSES as readonly string[]).includes(status)) {
      redirect("/admin?tab=feedback&error=invalid_feedback");
    }
    updateFeedbackStatus(feedbackId, status as FeedbackStatus);
    setMeta({ feedbackId, status });
    redirect("/admin?tab=feedback&toast=feedback_updated");
  });
}
