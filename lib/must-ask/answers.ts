import type { AttentionItem } from "@/lib/types";

import type { MustAskEffect } from "./effects";

/** The options that let the work go ahead; a send-back or a stop lets nothing on the list happen. */
export const MUST_ASK_YES: ReadonlySet<string> = new Set(["accept", "allow"]);

/** The effects a person said yes to in a question that showed them. The kind of account is the store's, never the caller's. */
export function allowedMustAsk(items: readonly AttentionItem[]): MustAskEffect[] {
  return items.flatMap(({ status, decision }) => (status === "answered" && decision?.answer?.answeredByKind === "person" && MUST_ASK_YES.has(decision.answer.optionId) ? (decision.mustAsk ?? []) : []));
}
