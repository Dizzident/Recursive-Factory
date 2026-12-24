"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser, safeNextPath } from "@/lib/auth";
import { RELEASE_UNCHANGED_OUTCOME } from "@/lib/autonomy/continuations";
import { answerDecision } from "@/lib/autonomy/decisions";
import { getLogger } from "@/lib/logging/logger";

const logger = getLogger("action.autonomy");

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
    const code = result.ok && result.alreadyAnswered ? "already_answered" : result.ok && result.outcome === RELEASE_UNCHANGED_OUTCOME ? "unchanged" : "answered";
    redirect(result.ok ? `${base}${join}decision=${code}` : `${base}${join}decisionError=${result.error}`);
  });
}
