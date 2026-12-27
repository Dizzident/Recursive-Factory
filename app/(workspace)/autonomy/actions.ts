"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser, safeNextPath } from "@/lib/auth";
import { RELEASE_UNCHANGED_OUTCOME } from "@/lib/autonomy/continuations";
import { answerDecision } from "@/lib/autonomy/decisions";
import { reviewWaitsAgain } from "@/lib/integration";
import { areNewTasksHeld, isDispatchPaused } from "@/lib/dispatch/pause";
import { getLogger } from "@/lib/logging/logger";
import type { AttentionItem } from "@/lib/types";
import { CONTINUE_FAILED_OUTCOME, NOT_FINISHED_START, STOP_ALREADY_FAILED_OUTCOME, STOP_CLOSED_OUTCOME, STOP_COMPLETED_OUTCOME, STOPPED_OUTCOME } from "@/lib/session-status";

const logger = getLogger("action.autonomy");

const OUTCOME_CODES = new Map<string | undefined, string>([
  [RELEASE_UNCHANGED_OUTCOME, "unchanged"],
  [STOPPED_OUTCOME, "stopped"],
  [STOP_ALREADY_FAILED_OUTCOME, "stop_already_failed"],
  [STOP_CLOSED_OUTCOME, "stop_closed"],
  [STOP_COMPLETED_OUTCOME, "stop_completed"],
  [CONTINUE_FAILED_OUTCOME, "continue_failed"]
]);

/** A yes that starts nothing yet, because an administrator paused new work or put new tasks on hold. */
function startWaits(item: AttentionItem, optionId: string): boolean {
  const action = item.decision?.action.type;
  if (optionId !== "approve" || (action !== "dispatch_tasks" && action !== "approve_plan")) return false;
  return isDispatchPaused(item.projectId) || (action === "dispatch_tasks" && areNewTasksHeld(item.projectId));
}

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
    // A saved answer that was not carried out in full never reads as carried out; "asked again" only where it is.
    const asksAgain = result.ok && !result.alreadyAnswered && (result.outcome?.startsWith(NOT_FINISHED_START) || reviewWaitsAgain(result.item));
    const code = !result.ok ? "answered" : result.alreadyAnswered ? "already_answered" : asksAgain ? "not_finished" : (OUTCOME_CODES.get(result.outcome) ?? (startWaits(result.item, optionId) ? "answered_waits" : "answered"));
    redirect(result.ok ? `${base}${join}decision=${code}` : `${base}${join}decisionError=${result.error}`);
  });
}
