import { getLogger } from "@/lib/logging/logger";
import { createFeedbackRecord, getFeedbackPromptState, getSystemSettings, saveFeedbackPromptState } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import { onPlaybookRunFeedback } from "@/lib/playbooks/review-trigger";
import { getPlaybookRun } from "@/lib/mock-db";
import { FEEDBACK_SUBJECT_TYPES } from "@/lib/types";
import type { Feedback, FeedbackSubjectType, User } from "@/lib/types";
import { resolveFeedbackSubject } from "./access";
import { feedbackCheckinsEnabled } from "./checkins";
import { decideFeedbackPrompt, recordPromptShown } from "./sampling";
import type { PromptDecision } from "./sampling";

const logger = getLogger("feedback");

export const MAX_COMMENT_CHARS = 2000;

export interface FeedbackInput {
  subjectType: string;
  subjectId: string;
  rating: string;
  comment?: string;
  pagePath?: string;
}

export type SubmitFeedbackResult = { ok: true; feedback: Feedback } | { ok: false; error: "invalid" | "forbidden"; message: string };

/** Local path only, no query string with tokens: the page the feedback was given on. */
export function sanitizePagePath(raw: string | undefined): string {
  const path = (raw ?? "").split(/[?#]/)[0];
  return path.startsWith("/") && !path.startsWith("//") ? path.slice(0, 200) : "/";
}

/**
 * Stores feedback from a signed-in user. Authorization happens here: the user must be able to see the subject. The
 * comment is redacted before it is stored, so nothing downstream (collectors, prompts) ever sees a secret.
 */
export function submitFeedback(user: Pick<User, "id" | "role">, input: FeedbackInput): SubmitFeedbackResult {
  if (!(FEEDBACK_SUBJECT_TYPES as readonly string[]).includes(input.subjectType) || (input.rating !== "good" && input.rating !== "bad") || !input.subjectId || input.subjectId.length > 200) {
    return { ok: false, error: "invalid", message: "Invalid feedback." };
  }
  const subjectType = input.subjectType as FeedbackSubjectType;
  const access = resolveFeedbackSubject(user, subjectType, input.subjectId);
  if (!access.ok) {
    return { ok: false, error: "forbidden", message: "You cannot give feedback on this." };
  }
  const feedback = createFeedbackRecord({
    userId: user.id,
    projectId: access.projectId,
    subjectType,
    subjectId: input.subjectId,
    rating: input.rating,
    comment: redactText((input.comment ?? "").trim().slice(0, MAX_COMMENT_CHARS)),
    pagePath: sanitizePagePath(input.pagePath)
  });
  logger.info("feedback received", { feedbackId: feedback.id, userId: user.id, projectId: access.projectId, subjectType, rating: feedback.rating });
  if (subjectType === "playbook_run") {
    const run = getPlaybookRun(input.subjectId);
    if (run) {
      onPlaybookRunFeedback(run.playbookId, feedback.rating);
    }
  }
  return { ok: true, feedback };
}

/**
 * Server-side claim of a prompt slot: refuses when the project's policy has check-ins off, within the cooldown and for
 * an item already asked about, otherwise remembers it. Sampling is the client's job; the rules here cannot be bypassed by a modified client.
 */
export function claimFeedbackPrompt(
  user: Pick<User, "id" | "role">,
  subjectType: string,
  subjectId: string,
  itemKey: string,
  now: Date = new Date()
): PromptDecision | { show: false; reason: "forbidden" | "disabled" } {
  const access = (FEEDBACK_SUBJECT_TYPES as readonly string[]).includes(subjectType) ? resolveFeedbackSubject(user, subjectType as FeedbackSubjectType, subjectId) : undefined;
  if (!access?.ok) {
    return { show: false, reason: "forbidden" };
  }
  // Before the prompt state is touched: a switched-off project must not use up the user's cooldown.
  if (!feedbackCheckinsEnabled(access.projectId)) {
    logger.debug("feedback prompt disabled by project policy", { userId: user.id, projectId: access.projectId });
    return { show: false, reason: "disabled" };
  }
  const settings = getSystemSettings();
  const state = getFeedbackPromptState(user.id);
  const decision = decideFeedbackPrompt(state, { sampleRate: settings.feedbackSampleRate, cooldownMinutes: settings.feedbackCooldownMinutes }, itemKey.slice(0, 300), now);
  if (decision.show) {
    saveFeedbackPromptState(user.id, recordPromptShown(state, itemKey.slice(0, 300), now));
  }
  return decision;
}
