import { answeredSentence } from "@/lib/autonomy/labels";
import { listAttentionItems } from "@/lib/mock-db";
import type { AttentionItem, Session } from "@/lib/types";

/** The longest approval note anyone is shown (builder and finished-work reviewers); the app stores no more. */
export const MAX_APPROVAL_NOTE_CHARS = 4000;

/**
 * The approvals of this session's plan, oldest first, from the app's decision records (any account's answer counts, the
 * operator's included), never from anything the session wrote. Whoever tells an agent that a person approved, or lets it
 * rely on that, has to keep a person's only (`answererKind`, lib/autonomy/who-accepted.ts).
 */
export function listPersonPlanApprovals(session: Pick<Session, "id" | "projectId">): AttentionItem[] {
  return listAttentionItems({ projectIds: [session.projectId] })
    .filter((item) => {
      const decision = item.decision;
      return item.kind === "decision" && decision?.action.type === "approve_plan" && decision.action.sessionId === session.id && decision.answer?.optionId === "approve" && Boolean(decision.answer.answeredByUserId);
    })
    .sort((a, b) => (a.decision!.answer!.answeredAt ?? "").localeCompare(b.decision!.answer!.answeredAt ?? ""));
}

/** Who approved this session's plan, for the question about letting it give way. */
export function planApprovalSentence(session: Pick<Session, "id" | "projectId">): string {
  const latest = listPersonPlanApprovals(session).at(-1);
  return latest ? answeredSentence(latest.decision!.answer, "approved this plan") : "No person approved this plan.";
}
