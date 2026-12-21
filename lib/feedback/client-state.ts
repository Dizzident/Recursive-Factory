import { decideFeedbackPrompt, recordPromptShown } from "./sampling";
import type { PromptDecision, PromptRules, PromptState } from "./sampling";

export const FEEDBACK_STORAGE_KEY = "rf.feedback.prompt";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readPromptState(storage: StorageLike): PromptState {
  try {
    const parsed = JSON.parse(storage.getItem(FEEDBACK_STORAGE_KEY) ?? "null") as Partial<PromptState> | null;
    return {
      lastShownAt: typeof parsed?.lastShownAt === "string" ? parsed.lastShownAt : undefined,
      shownItems: Array.isArray(parsed?.shownItems) ? parsed.shownItems.filter((item): item is string => typeof item === "string") : []
    };
  } catch {
    return { shownItems: [] };
  }
}

/**
 * Client-side decision with sampling. When it says "show" the item is remembered immediately, so a reload, a second
 * tab or a dismissal never asks twice. Storage failures (private mode) fall back to "do not show".
 */
export function decideAndRemember(storage: StorageLike, rules: PromptRules, itemKey: string, now: Date, random: number): PromptDecision {
  try {
    const state = readPromptState(storage);
    const decision = decideFeedbackPrompt(state, rules, itemKey, now, random);
    // A sampled-out item is remembered too, so a refresh cannot re-roll the dice for the same item.
    if (decision.show) {
      storage.setItem(FEEDBACK_STORAGE_KEY, JSON.stringify(recordPromptShown(state, itemKey, now)));
    } else if (decision.reason === "not_sampled") {
      storage.setItem(FEEDBACK_STORAGE_KEY, JSON.stringify({ ...state, shownItems: [...state.shownItems, itemKey].slice(-500) }));
    }
    return decision;
  } catch {
    return { show: false, reason: "not_sampled" };
  }
}
