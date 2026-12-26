import { getUserById, OPERATOR_USER_ID } from "@/lib/mock-db";
import type { AttentionItem, DecisionRecord } from "@/lib/types";

import type { MustAskEffect } from "./effects";

/** The options that let the work go ahead; a send-back, a stop or an undo lets nothing on the list happen. */
export const MUST_ASK_YES: ReadonlySet<string> = new Set(["accept", "allow"]);

/**
 * Until the operator had an account of its own it answered through the owner's (`u-admin`): those stored answers are the
 * operator's. The same rule as `answererKind` (lib/autonomy/who-accepted.ts, on operator/b1-final at 663ad312), kept here
 * so that this check does not wait for that branch.
 */
const OPERATOR_USED_ADMIN_UNTIL = Date.parse("2026-12-26T03:16:00.000Z");
const ADMIN_USER_ID = "u-admin";

/**
 * Whether an answer is a person's: recorded as one, not by the operator's account or by `u-admin` before the operator had
 * its own, with a readable time, and from an account that is still a person's. A kind changed later, in either direction,
 * or an account that is gone makes nothing a person's. The kind of account is the store's, never the caller's.
 */
export function personAnswered(answer: DecisionRecord["answer"]): boolean {
  if (!answer || answer.answeredByKind !== "person" || answer.answeredByUserId === OPERATOR_USER_ID) return false;
  const at = Date.parse(answer.answeredAt);
  if (!Number.isFinite(at) || (answer.answeredByUserId === ADMIN_USER_ID && at < OPERATOR_USED_ADMIN_UNTIL)) return false;
  return getUserById(answer.answeredByUserId)?.kind === "person";
}

/** The effects a person said yes to in a question that showed them. */
export function allowedMustAsk(items: readonly AttentionItem[]): MustAskEffect[] {
  return items.flatMap(({ status, decision }) => (status === "answered" && decision && MUST_ASK_YES.has(decision.answer?.optionId ?? "") && personAnswered(decision.answer) ? (decision.mustAsk ?? []) : []));
}
