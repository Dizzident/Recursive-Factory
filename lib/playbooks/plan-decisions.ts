import { listAttentionItems } from "@/lib/mock-db";
import type { AttentionItem, Session } from "@/lib/types";

/** The longest approval note anyone is shown (builder and finished-work reviewers); the app stores no more. */
export const MAX_APPROVAL_NOTE_CHARS = 4000;

/**
 * A person's approvals of this session's plan, oldest first, from the app's decision records (only people answer
 * them), never from anything the session wrote.
 */
export function listPersonPlanApprovals(session: Pick<Session, "id" | "projectId">): AttentionItem[] {
  return listAttentionItems({ projectIds: [session.projectId] })
    .filter((item) => {
      const decision = item.decision;
      return item.kind === "decision" && decision?.action.type === "approve_plan" && decision.action.sessionId === session.id && decision.answer?.optionId === "approve" && Boolean(decision.answer.answeredByUserId);
    })
    .sort((a, b) => (a.decision!.answer!.answeredAt ?? "").localeCompare(b.decision!.answer!.answeredAt ?? ""));
}
