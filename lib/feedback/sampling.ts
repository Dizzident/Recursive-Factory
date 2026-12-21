/**
 * Decides whether the small "How is this going?" prompt may be shown. Pure: the caller supplies the stored state,
 * the clock and the random number. The same rules run in the browser (localStorage state, with sampling) and on the
 * server (database state, cooldown and "never twice" only), so a client cannot bypass them.
 */
export interface PromptRules {
  /** Share of completions (0-1) that show the prompt. */
  sampleRate: number;
  cooldownMinutes: number;
}

export interface PromptState {
  lastShownAt?: string;
  shownItems: string[];
}

export type PromptDecision = { show: true } | { show: false; reason: "already_asked" | "cooldown" | "not_sampled" };

export function decideFeedbackPrompt(
  state: PromptState,
  rules: PromptRules,
  itemKey: string,
  now: Date,
  /** A value in [0, 1). Pass undefined to skip sampling (the server only enforces cooldown and uniqueness). */
  random?: number
): PromptDecision {
  if (state.shownItems.includes(itemKey)) {
    return { show: false, reason: "already_asked" };
  }
  if (state.lastShownAt) {
    const elapsed = now.getTime() - Date.parse(state.lastShownAt);
    if (Number.isFinite(elapsed) && elapsed < rules.cooldownMinutes * 60_000) {
      return { show: false, reason: "cooldown" };
    }
  }
  if (random !== undefined && !(random < rules.sampleRate)) {
    return { show: false, reason: "not_sampled" };
  }
  return { show: true };
}

export const MAX_REMEMBERED_ITEMS = 500;

export function recordPromptShown(state: PromptState, itemKey: string, now: Date): PromptState {
  return { lastShownAt: now.toISOString(), shownItems: [...state.shownItems, itemKey].slice(-MAX_REMEMBERED_ITEMS) };
}

/** Stable key for one thing a prompt can be about. */
export function promptItemKey(subjectType: string, subjectId: string, moment: string): string {
  return `${subjectType}:${subjectId}:${moment}`;
}
