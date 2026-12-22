import { decideEscalation, decideSpend } from "@/lib/autonomy/policy";
import type { GateOutcome, SpendSnapshot } from "@/lib/autonomy/policy";
import type { PolicyRules } from "@/lib/types";
import { getAutopilotCounter, incrementAutopilotCounter, listClaudeUsage, resetAutopilotCounter } from "@/lib/mock-db";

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

export type FailureKind = "session" | "playbook" | "task" | "resume" | "checks" | "owner_review" | "integration_update" | "unfinished";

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
export function checkEscalation(rules: PolicyRules, kind: FailureKind, refId: string): GateOutcome {
  return decideEscalation(rules, failureCount(kind, refId));
}
