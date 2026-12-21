import { getPlaybook, getPlaybookRun, listAttentionItems, listFeedback, listPlaybookRuns } from "@/lib/mock-db";
import type { Playbook, PlaybookRun } from "@/lib/types";

/** Objective, code-computed facts about one run. No model is involved. */
export interface RunSignals {
  /** "finished" = completed with a report; "stopped" = budget/turn/time limit; "failed" = error. */
  outcome: "finished" | "stopped" | "failed" | "in_progress";
  stopReason?: "budget" | "turns_or_timeout" | "failure";
  /** Cost as a share of the playbook's budget (1 = the whole budget). */
  costShareOfBudget?: number;
  turnsUsed?: number;
  turnShareOfMax?: number;
  durationSeconds?: number;
  findingsCount: number;
  /** Findings that asked for a human (kind "attention"). */
  attentionFindings: number;
  attentionAcknowledged: number;
  attentionDismissed: number;
  attentionOpen: number;
  /** Dismissed / (acknowledged + dismissed); undefined until a human decided on at least one. */
  dismissedShare?: number;
  /** Findings whose title repeats within the report or an earlier run of the playbook. */
  duplicateFindings: number;
  feedbackGood: number;
  feedbackBad: number;
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

export function outcomeOf(run: Pick<PlaybookRun, "status">): RunSignals["outcome"] {
  if (run.status === "completed") return "finished";
  if (run.status === "stopped_budget" || run.status === "stopped_timeout") return "stopped";
  if (run.status === "failed") return "failed";
  return "in_progress";
}

/**
 * Computes the objective signals of a run. `budget` should be the budget the run ran with; the playbook's current
 * budget is used when the caller has nothing better.
 */
export function computeRunSignals(
  run: PlaybookRun,
  playbook: Pick<Playbook, "budget" | "id">,
  earlierRuns: PlaybookRun[] = listPlaybookRuns(playbook.id).filter((other) => other.createdAt < run.createdAt)
): RunSignals {
  const outcome = outcomeOf(run);
  const findings = run.report?.findings ?? [];
  const seen = new Set<string>();
  for (const earlier of earlierRuns.slice(0, 10)) {
    for (const finding of earlier.report?.findings ?? []) {
      seen.add(normalizeTitle(finding.title));
    }
  }
  let duplicates = 0;
  const inThisReport = new Set<string>();
  for (const finding of findings) {
    const key = normalizeTitle(finding.title);
    if (inThisReport.has(key) || seen.has(key)) {
      duplicates += 1;
    }
    inThisReport.add(key);
  }

  const items = listAttentionItems({ projectIds: [run.projectId] }).filter((item) => item.sourceRunId === run.id);
  const acknowledged = items.filter((item) => item.status === "acknowledged").length;
  const dismissed = items.filter((item) => item.status === "dismissed").length;
  const decided = acknowledged + dismissed;
  const feedback = listFeedback({ subjectType: "playbook_run", subjectId: run.id });

  const started = run.startedAt ? Date.parse(run.startedAt) : Number.NaN;
  const finished = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
  return {
    outcome,
    stopReason: run.status === "stopped_budget" ? "budget" : run.status === "stopped_timeout" ? "turns_or_timeout" : run.status === "failed" ? "failure" : undefined,
    costShareOfBudget: typeof run.costUsd === "number" && playbook.budget.maxBudgetUsd > 0 ? run.costUsd / playbook.budget.maxBudgetUsd : undefined,
    turnsUsed: run.turnsUsed,
    turnShareOfMax: typeof run.turnsUsed === "number" && playbook.budget.maxTurns > 0 ? run.turnsUsed / playbook.budget.maxTurns : undefined,
    durationSeconds: Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, Math.round((finished - started) / 1000)) : undefined,
    findingsCount: findings.length,
    attentionFindings: findings.filter((finding) => finding.kind === "attention").length,
    attentionAcknowledged: acknowledged,
    attentionDismissed: dismissed,
    attentionOpen: items.filter((item) => item.status === "open").length,
    dismissedShare: decided ? dismissed / decided : undefined,
    duplicateFindings: duplicates,
    feedbackGood: feedback.filter((row) => row.rating === "good").length,
    feedbackBad: feedback.filter((row) => row.rating === "bad").length
  };
}

export function signalsForRunId(runId: string): RunSignals | undefined {
  const run = getPlaybookRun(runId);
  const playbook = run ? getPlaybook(run.playbookId) : undefined;
  return run && playbook ? computeRunSignals(run, playbook) : undefined;
}

/** One-line rendering for prompts and the UI. */
export function describeSignals(signals: RunSignals): string {
  const parts: string[] = [signals.outcome === "stopped" ? `stopped (${signals.stopReason})` : signals.outcome];
  if (signals.costShareOfBudget !== undefined) parts.push(`cost ${Math.round(signals.costShareOfBudget * 100)}% of budget`);
  if (signals.turnsUsed !== undefined) parts.push(`${signals.turnsUsed} turns`);
  if (signals.durationSeconds !== undefined) parts.push(`${signals.durationSeconds}s`);
  parts.push(`${signals.findingsCount} findings`);
  if (signals.attentionFindings) {
    parts.push(`attention: ${signals.attentionAcknowledged} acknowledged, ${signals.attentionDismissed} dismissed, ${signals.attentionOpen} open`);
  }
  if (signals.duplicateFindings) parts.push(`${signals.duplicateFindings} duplicate findings`);
  if (signals.feedbackGood || signals.feedbackBad) parts.push(`feedback ${signals.feedbackGood} good / ${signals.feedbackBad} bad`);
  return parts.join(", ");
}
