"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser, safeNextPath } from "@/lib/auth";
import { RELEASE_UNCHANGED_OUTCOME } from "@/lib/autonomy/continuations";
import { answerDecision } from "@/lib/autonomy/decisions";
import { getLogger } from "@/lib/logging/logger";
import { STOP_ALREADY_FAILED_OUTCOME, STOP_CLOSED_OUTCOME, STOP_COMPLETED_OUTCOME, STOPPED_OUTCOME } from "@/lib/session-status";

const logger = getLogger("action.autonomy");

const OUTCOME_CODES = new Map<string | undefined, string>([
  [RELEASE_UNCHANGED_OUTCOME, "unchanged"],
  [STOPPED_OUTCOME, "stopped"],
  [STOP_ALREADY_FAILED_OUTCOME, "stop_already_failed"],
  [STOP_CLOSED_OUTCOME, "stop_closed"],
  [STOP_COMPLETED_OUTCOME, "stop_completed"]
]);

/** Answers a decision request. Authorization (project member or admin; policy changes need more) is inside answerDecision. */
export async function answerDecisionAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/autonomy#answerDecision" }, async (_log, setMeta) => {
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });
    const itemId = String(formData.get("itemId") || "");
    const optionId = String(formData.get("optionId") || "");
    const note = String(formData.get("text") || "");
    const result = await answerDecision({ itemId, user: actor, optionId, text: note });
    setMeta({ decisionId: itemId, optionId, ok: result.ok, ...(result.ok ? { alreadyAnswered: result.alreadyAnswered } : { error: result.error }) });
    const base = safeNextPath(String(formData.get("returnTo") || "")) ?? "/dashboard";
    const join = base.includes("?") ? "&" : "?";
    // Only a fixed code goes in the address, never the outcome text.
    const code = !result.ok ? "answered" : result.alreadyAnswered ? "already_answered" : (OUTCOME_CODES.get(result.outcome) ?? "answered");
    redirect(result.ok ? `${base}${join}decision=${code}` : `${base}${join}decisionError=${result.error}`);
  });
}
