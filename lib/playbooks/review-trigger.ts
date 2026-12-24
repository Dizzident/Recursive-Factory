import { getLogger, serializeError } from "@/lib/logging/logger";
import { getPlaybook, listPlaybookRuns, listPlaybooks, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { reviewTargetsOf } from "@/lib/playbooks/grading";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import type { StartPlaybookRunResult } from "@/lib/playbooks/runner";
import type { Playbook } from "@/lib/types";

const logger = getLogger("playbooks.review-trigger");

/** At most one event-triggered review per playbook in this window. */
export const REVIEW_TRIGGER_DEBOUNCE_MS = 6 * 60 * 60 * 1000;
const FAILED_STATUSES = ["failed", "stopped_budget", "stopped_timeout"];

export type ReviewTriggerReason = "consecutive_failures" | "bad_feedback";

export interface ReviewTriggerDeps {
  now?: () => Date;
  start?: (playbookId: string, options: { trigger: "event"; input: string }) => StartPlaybookRunResult;
}

export type ReviewTriggerResult =
  | { queued: true; reviewerId: string; runId: string }
  | { queued: false; reason: "no_reviewer" | "debounced" | "is_reviewer" | "reviewer_busy" | "playbook_missing" | "start_failed" };

function debounceKey(playbookId: string): string {
  return `playbook_review_triggered:${playbookId}`;
}

/** The enabled playbook with the review collector whose targets cover the playbook (never the playbook itself). */
export function findReviewerFor(target: Playbook): Playbook | undefined {
  return listPlaybooks({ projectIds: [target.projectId] }).find(
    (candidate) => candidate.enabled && candidate.collectors.includes("playbook_review") && reviewTargetsOf(candidate).some((covered) => covered.id === target.id)
  );
}

/**
 * Queues a Playbook Reviewer run for one playbook, at most once per six hours per playbook. The reviewer itself never
 * triggers itself (that would loop); its own problems are caught by the daily review.
 */
export function queueReviewFor(playbookId: string, reason: ReviewTriggerReason, deps: ReviewTriggerDeps = {}): ReviewTriggerResult {
  const now = (deps.now ?? (() => new Date()))();
  const target = getPlaybook(playbookId);
  if (!target) {
    return { queued: false, reason: "playbook_missing" };
  }
  const reviewer = findReviewerFor(target);
  if (!reviewer) {
    return { queued: false, reason: "no_reviewer" };
  }
  if (reviewer.id === target.id) {
    return { queued: false, reason: "is_reviewer" };
  }
  const last = Number(readMetadataValue(debounceKey(playbookId)) ?? 0);
  if (Number.isFinite(last) && now.getTime() - last < REVIEW_TRIGGER_DEBOUNCE_MS) {
    return { queued: false, reason: "debounced" };
  }
  const input = `Event-triggered review: focus on playbook "${target.name}" (${target.id}) — ${reason === "bad_feedback" ? "a run got bad user feedback" : "its last two runs failed or were stopped"}.`;
  const started = (deps.start ?? ((id, options) => startPlaybookRun(id, options)))(reviewer.id, { trigger: "event", input });
  if (!started.ok) {
    logger.warn("triggered review not started", { playbookId, reviewerId: reviewer.id, projectId: target.projectId, reason: started.reason });
    return { queued: false, reason: started.reason === "already_running" ? "reviewer_busy" : "start_failed" };
  }
  writeMetadataValue(debounceKey(playbookId), String(now.getTime()));
  logger.info("review triggered", { playbookId, reviewerId: reviewer.id, projectId: target.projectId, runId: started.run.id, reason });
  return { queued: true, reviewerId: reviewer.id, runId: started.run.id };
}

/** Call when a run has ended: two failed/stopped runs in a row queue a review. */
export function onPlaybookRunFinished(playbookId: string, deps: ReviewTriggerDeps = {}): ReviewTriggerResult | undefined {
  try {
    const finished = listPlaybookRuns(playbookId).filter((run) => run.status !== "queued" && run.status !== "running" && !run.noModelCall);
    const [latest, previous] = finished;
    if (latest && previous && FAILED_STATUSES.includes(latest.status) && FAILED_STATUSES.includes(previous.status)) {
      return queueReviewFor(playbookId, "consecutive_failures", deps);
    }
  } catch (error) {
    logger.error("review trigger failed", { playbookId, error: serializeError(error) });
  }
  return undefined;
}

/** Call when a playbook run received feedback. Only "bad" feedback queues a review. */
export function onPlaybookRunFeedback(playbookId: string, rating: "good" | "bad", deps: ReviewTriggerDeps = {}): ReviewTriggerResult | undefined {
  if (rating !== "bad") {
    return undefined;
  }
  try {
    return queueReviewFor(playbookId, "bad_feedback", deps);
  } catch (error) {
    logger.error("review trigger failed", { playbookId, error: serializeError(error) });
    return undefined;
  }
}
