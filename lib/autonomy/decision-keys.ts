import { findDecisionByKey } from "@/lib/mock-db";
import type { AttentionItem } from "@/lib/types";

/**
 * Keys of questions that can be asked again. The first question has the plain key (`base`), later ones `base:1`,
 * `base:2` and so on: a stored question keeps its answer, so asking again needs a new record.
 */
const keyOf = (base: string, number: number) => (number ? `${base}:${number}` : base);

/** Whether `key` is the question `base` or one asked again under it. */
export function isQuestionKey(key: string | undefined, base: string): boolean {
  return key === base || (key !== undefined && key.startsWith(`${base}:`) && /^\d+$/.test(key.slice(base.length + 1)));
}

/** The last question asked under `base`, and the key the next one would get. */
export function latestQuestion(projectId: string, base: string): { latest?: AttentionItem; nextKey: string } {
  let latest: AttentionItem | undefined;
  for (let number = 0; ; number += 1) {
    const found = findDecisionByKey(projectId, keyOf(base, number));
    if (!found) return { latest, nextKey: keyOf(base, number) };
    latest = found;
  }
}

/**
 * How long an answer may take to be carried out (it can wait for a running dispatcher pass). A question answered less
 * than this ago is not asked again by a pass that looks meanwhile.
 */
export const ANSWER_SETTLES_MS = 5 * 60_000;

export function answerMayBeInProgress(item: AttentionItem, now: number = Date.now()): boolean {
  const at = item.decision?.answer?.answeredAt;
  return at !== undefined && now - Date.parse(at) < ANSWER_SETTLES_MS;
}
