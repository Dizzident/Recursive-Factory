/**
 * The one sentence the session page's header shows about its change delivery workflow: the step, its state and whether
 * a question is open. Shown to everyone who passes the project access check (accepted by the project owner,
 * 2026-12-25, it-926), so it carries step names only: no times, titles or decision text.
 */
import { latestQuestion } from "@/lib/autonomy/decision-keys";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { findDecisionByKey, getAttentionItem, listAttentionItems } from "@/lib/mock-db";
import { oneLine } from "@/lib/playbooks/text";
import { END_STEP_SENTENCES, shownEndReason } from "@/lib/session-status";
import type { AttentionItem, Session } from "@/lib/types";
import { deliveryRunsFor } from "@/lib/workflows/delivery";
import { ACTIVE_RUN } from "@/lib/workflows/types";
import type { StepDefinition, WorkflowRun } from "@/lib/workflows/types";

const logger = getLogger("session.step");

const ENDED_RUN = { completed: "Workflow finished.", failed: "Workflow ended without finishing.", cancelled: "Workflow cancelled." } as const;

type Question = "open" | "closed" | "none";

/** A question counts only if its item exists, is a decision and belongs to this project. */
function questionState(item: AttentionItem | undefined, projectId: string): Question {
  if (!item || item.kind !== "decision" || item.projectId !== projectId) return "none";
  return item.status === "open" ? "open" : "closed";
}

/** The integrate step stores no decision id: its question is found by the keys lib/integration.ts asks under. */
function heldMergeQuestion(session: Session): Question {
  const state = session.integrationState;
  if (state?.status !== "awaiting_review" || !state.heldTree) return "none";
  // Held for the day's one question (decision 0066): the question that shows this very merge.
  if (state.mustAskHeld?.tree === state.heldTree) {
    const shown = listAttentionItems({ projectIds: [session.projectId] }).filter(({ decision }) => decision?.action.type === "record_only" && decision.action.topic === "main_door" && (decision.action.groups ?? []).some(({ held }) => held?.sessionId === session.id && held.tree === state.heldTree));
    if (shown.some(({ status }) => status === "open")) return "open";
    if (shown.length) return "closed";
  }
  const key = `integration_review:${session.id}:${state.heldTree}`;
  let found: Question = "none";
  for (let round = 0; ; round += 1) {
    const item = findDecisionByKey(session.projectId, round ? `${key}:${round}` : key);
    if (!item) return found;
    found = questionState(item, session.projectId);
    if (found === "open") return found;
  }
}

function stepQuestion(session: Session, run: WorkflowRun, step: StepDefinition): Question {
  if (step.uses === "delivery.integrate") return heldMergeQuestion(session);
  const decisionId = run.states[step.id].ref?.decisionId;
  if (!decisionId) return "none";
  const item = getAttentionItem(decisionId);
  const state = questionState(item, session.projectId);
  // One whose answer could not be carried out is asked again under a later key; the step keeps the first.
  return state === "closed" ? questionState(latestQuestion(session.projectId, item!.decision!.dedupeKey).latest, session.projectId) : state;
}

/**
 * The step a review sent the work back to. Every step after it carries the reasons too, so it is the one none of whose
 * inputs does.
 */
function sentBack(run: WorkflowRun, step: StepDefinition): boolean {
  return Boolean(run.states[step.id].data?.handBack) && !step.needs.some((need) => run.states[need]?.data?.handBack);
}

function sentence(session: Session): string | undefined {
  // The page already says why a closed plan never ran.
  if (session.closedReason) return undefined;
  const runs = deliveryRunsFor(session.id);
  const run = runs.find((entry) => ACTIVE_RUN.includes(entry.status)) ?? runs.at(-1);
  // Said only when no step has an open question: the question comes first.
  const ended = shownEndReason(session);
  const failed = session.status !== "failed" ? undefined : ended ? END_STEP_SENTENCES[ended] : "No step in progress: the session failed.";
  if (!run) return failed ?? "No workflow step recorded.";
  if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") return failed ?? ENDED_RUN[run.status];

  const running = run.steps.filter((step) => run.states[step.id].status === "running");
  if (!running.length) return failed ?? "No step is running.";
  const names = (steps: StepDefinition[]) => steps.map((step) => oneLine(step.name, 80)).join(", ");
  const questions = running.map((step) => ({ step, question: stepQuestion(session, run, step) }));
  const asking = questions.filter((entry) => entry.question === "open").map((entry) => entry.step);
  if (asking.length) {
    return `${names(asking)}: waiting for an answer. ${asking.length === 1 ? "The question is" : "The questions are"} on the Dashboard.`;
  }
  if (failed) return failed;
  const answered = questions.filter((entry) => entry.question === "closed").map((entry) => entry.step);
  if (answered.length) return `${names(answered)}: the question is closed; the workflow has not moved on yet.`;
  const returned = running.filter((step) => sentBack(run, step));
  if (returned.length) return `${names(returned)}: sent back for changes.`;
  return `${names(running)}: in progress.`;
}

export function sessionStepSentence(session: Session): string | undefined {
  try {
    return sentence(session);
  } catch (error) {
    logger.error("reading the session's workflow step failed", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    return "The workflow step could not be read. Reload the page to try again.";
  }
}
