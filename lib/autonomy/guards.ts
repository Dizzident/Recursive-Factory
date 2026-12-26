import { decideEscalation, decideSpend } from "@/lib/autonomy/policy";
import type { GateOutcome, SpendSnapshot } from "@/lib/autonomy/policy";
import type { AttentionItem, DecisionAction, ImprovementTask, PolicyRules } from "@/lib/types";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import {
  findDecisionByKey,
  getAutopilotCounter,
  incrementAutopilotCounter,
  listAttentionItems,
  listClaudeUsage,
  listSessionsForProject,
  resetAutopilotCounter,
  withdrawDecisionItem
} from "@/lib/mock-db";

/** Spend so far today and this month (UTC) from the Claude cost ledger. */
export function projectSpend(projectId: string, now: Date = new Date()): SpendSnapshot {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const records = listClaudeUsage(projectId, monthStart);
  const sum = (since: string) => records.filter((record) => record.createdAt >= since).reduce((total, record) => total + record.costUsd, 0);
  return { todayUsd: sum(dayStart), monthUsd: sum(monthStart) };
}

/** Rough cost of starting one more session: the average of the project's recent session spend, never less than a floor. */
export function estimateSessionCostUsd(projectId: string, now: Date = new Date()): number {
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const sessions = listClaudeUsage(projectId, since).filter((record) => record.source === "session");
  if (!sessions.length) {
    return 2;
  }
  const average = sessions.reduce((total, record) => total + record.costUsd, 0) / sessions.length;
  return Math.max(1, Math.round(average * 100) / 100);
}

/** Spend guard: asks when the action's estimated cost would push today or this month over the budget. */
export function checkSpend(rules: PolicyRules, projectId: string, estimateUsd: number, now: Date = new Date()): GateOutcome {
  return decideSpend(rules, projectSpend(projectId, now), estimateUsd);
}

/**
 * Spend guard for resuming a session a person retried after an escalation: the agents already working have not
 * recorded their cost yet, so each counts as one more estimate. No over-budget allowance applies.
 */
export function checkRetrySpend(rules: PolicyRules, projectId: string, sessionId: string, now: Date = new Date()): GateOutcome {
  const working = listSessionsForProject(projectId).filter((session) => session.status === "executing" && session.id !== sessionId).length;
  return checkSpend(rules, projectId, estimateSessionCostUsd(projectId, now) * (working + 1), now);
}

/**
 * `spend_allowance` (session: a person allowed one revision or restart over budget) and `spend_hold` (task: times it was held for the
 * budget) are not failures. They share the counter keys so that deleting a project removes them too.
 */
export type FailureKind = "session" | "playbook" | "task" | "resume" | "checks" | "owner_review" | "integration_update" | "unfinished" | "spend_allowance" | "spend_hold";

function failureKey(kind: FailureKind, refId: string): string {
  return `failures:${kind}:${refId}`;
}

export function recordFailure(kind: FailureKind, refId: string): number {
  return incrementAutopilotCounter(failureKey(kind, refId));
}

export function clearFailures(kind: FailureKind, refId: string): void {
  resetAutopilotCounter(failureKey(kind, refId));
}

export function failureCount(kind: FailureKind, refId: string): number {
  return getAutopilotCounter(failureKey(kind, refId));
}

/** Escalation guard: once the same thing failed N times in a row, stop retrying and ask. */
/** The dispatcher stops trying such a task and asks whether to go on. */
export function failedTooOften(task: Pick<ImprovementTask, "id" | "dispatchAttempts">, maxFailures: number): boolean {
  return (task.dispatchAttempts ?? 0) >= maxFailures || failureCount("task", task.id) >= maxFailures;
}

export function checkEscalation(rules: PolicyRules, kind: FailureKind, refId: string): GateOutcome {
  return decideEscalation(rules, failureCount(kind, refId));
}

/** A person allowed going over the budget for this session. One revision or restart uses it up; a successful turn ends it too. */
export function allowSessionOverBudget(sessionId: string): void {
  if (!hasSpendAllowance(sessionId)) {
    recordFailure("spend_allowance", sessionId);
  }
}

export function hasSpendAllowance(sessionId: string): boolean {
  return failureCount("spend_allowance", sessionId) > 0;
}

export function clearSpendAllowance(sessionId: string): void {
  clearFailures("spend_allowance", sessionId);
}

/** Every time the allowance lets something run over budget is listed for a person to see. */
export function recordAllowanceUse(projectId: string, sessionId: string, use: string): void {
  recordAutopilotEvent({
    projectId,
    ruleId: "spend",
    kind: "automatic",
    summary: `Used the over-budget allowance of ${sessionId} to ${use}`,
    outcome: "A person allowed going over the budget for this work.",
    refs: { sessionId }
  });
}

export function findOpenSpendQuestion(projectId: string, matches: (action: DecisionAction) => boolean): AttentionItem | undefined {
  return listAttentionItems({ projectIds: [projectId], status: "open" }).find(
    (item) => item.kind === "decision" && item.decision?.ruleId === "spend" && matches(item.decision.action)
  );
}

/** A batch question about any of these tasks is out of date once they are planned, or asked about as another batch. */
export function withdrawBatchSpendQuestions(projectId: string, taskIds: string[]): void {
  const ids = new Set(taskIds);
  for (let open; (open = findOpenSpendQuestion(projectId, (action) => action.type === "dispatch_tasks" && action.taskIds.some((id) => ids.has(id)))); ) {
    withdrawDecisionItem(open.id);
  }
}

/** Whether "Not now" was answered for this session on `day` (YYYY-MM-DD, UTC), whatever day the question was asked. */
export function resumeSpendRefusedOn(projectId: string, sessionId: string, day: string): boolean {
  return listAttentionItems({ projectIds: [projectId], status: "answered" }).some(
    (item) =>
      item.decision?.ruleId === "spend" &&
      item.decision.action.type === "resume_session" &&
      item.decision.action.sessionId === sessionId &&
      item.decision.answer?.optionId === "later" &&
      item.decision.answer.answeredAt.startsWith(day)
  );
}

export function withdrawResumeSpendQuestion(projectId: string, sessionId: string): void {
  const open = findOpenSpendQuestion(projectId, (action) => action.type === "resume_session" && action.sessionId === sessionId);
  if (open) {
    withdrawDecisionItem(open.id);
  }
}

/**
 * The dedupe key for a budget question: `base`, then `base:1`, `base:2` and so on. An open question is reused under its
 * key, and one answered with `refusingOptionId` means refused. An earlier "Allow it" (or a withdrawn question) is used
 * up: it neither refuses nor keeps a new question from being asked.
 */
export function budgetQuestionKey(projectId: string, base: string, refusingOptionId: string): { key: string; refused: boolean } {
  for (let number = 0; ; number += 1) {
    const key = number ? `${base}:${number}` : base;
    const existing = findDecisionByKey(projectId, key);
    if (!existing || existing.status === "open") {
      return { key, refused: false };
    }
    if (existing.decision?.answer?.optionId === refusingOptionId) {
      return { key, refused: true };
    }
  }
}
