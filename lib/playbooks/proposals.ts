import { proposalRaisesSpend } from "@/lib/autonomy/policy";
import { getLogger } from "@/lib/logging/logger";
import {
  createPlaybookProposal,
  getCurrentPlaybookVersionNumber,
  getPlaybook,
  isNonPersonAccount,
  getPlaybookProposal,
  listPlaybookProposals,
  listFinishedPlaybookRunsByVersion,
  ONLY_PERSON_RAISES_COST,
  updateImprovementTaskStatus,
  updatePlaybookProposal
} from "@/lib/mock-db";
import { applyChangeToConfig, diffForChange, snapshotPlaybook } from "@/lib/playbooks/snapshot";
import { redactText, oneLine } from "@/lib/playbooks/text";
import { applyPlaybookConfig } from "@/lib/playbooks/versions";
import { validatePlaybookInput } from "@/lib/playbooks/validation";
import { PLAYBOOK_COLLECTOR_IDS, PLAYBOOK_EFFORTS, PROPOSAL_CHANGE_FIELDS } from "@/lib/types";
import type {
  Playbook,
  PlaybookChange,
  PlaybookCollectorId,
  PlaybookEffort,
  PlaybookProposal,
  PlaybookRun,
  PlaybookTrigger,
  ProposalGrade,
  ReportedProposal
} from "@/lib/types";

const logger = getLogger("playbooks.proposals");

export const MAX_PROPOSALS_PER_RUN = 3;
export const MAX_PROPOSAL_VALUE_CHARS = 20_000;

function isScore(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5;
}

/**
 * Priority 0-100 from the four 1-5 grades: impact and evidence raise it, risk and effort lower it.
 * Weights: impact 35%, evidence 30%, safety (6 - risk) 20%, ease (6 - effort) 15%.
 */
export function proposalPriority(grade: Pick<ProposalGrade, "impact" | "evidence" | "risk" | "effort">): number {
  const weighted = grade.impact * 0.35 + grade.evidence * 0.3 + (6 - grade.risk) * 0.2 + (6 - grade.effort) * 0.15;
  return Math.round(((weighted - 1) / 4) * 100) || 0;
}

export function gradeProposal(input: { impact: unknown; evidence: unknown; risk: unknown; effort: unknown }): { ok: true; grade: ProposalGrade } | { ok: false; errors: string[] } {
  const errors = (["impact", "evidence", "risk", "effort"] as const).filter((key) => !isScore(input[key])).map((key) => `${key} must be a whole number from 1 to 5.`);
  if (errors.length) {
    return { ok: false, errors };
  }
  const grade = { impact: input.impact as number, evidence: input.evidence as number, risk: input.risk as number, effort: input.effort as number };
  return { ok: true, grade: { ...grade, priority: proposalPriority(grade) } };
}

/** Parses the model's `field` + string `value` into a typed change. Text fields are taken verbatim; the rest are JSON or simple strings. */
export function parseProposalChange(field: unknown, rawValue: unknown): PlaybookChange | undefined {
  if (typeof field !== "string" || !(PROPOSAL_CHANGE_FIELDS as readonly string[]).includes(field)) {
    return undefined;
  }
  const value = typeof rawValue === "string" ? rawValue : rawValue === null || rawValue === undefined ? "" : JSON.stringify(rawValue);
  if (value.length > MAX_PROPOSAL_VALUE_CHARS) {
    return undefined;
  }
  const json = (): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  };
  switch (field) {
    case "promptTemplate":
    case "instructions":
      return value.trim() ? { field, value } : undefined;
    case "budget": {
      const parsed = (typeof rawValue === "object" && rawValue ? rawValue : json()) as Record<string, unknown> | undefined;
      if (!parsed || typeof parsed !== "object") return undefined;
      const { maxBudgetUsd, maxTurns, timeoutMinutes } = parsed;
      if (typeof maxBudgetUsd !== "number" || typeof maxTurns !== "number" || typeof timeoutMinutes !== "number") return undefined;
      return { field, value: { maxBudgetUsd, maxTurns, timeoutMinutes } };
    }
    case "schedule": {
      const text = value.trim();
      if (text.toLowerCase() === "manual") return { field, value: { kind: "manual" } };
      const parsed = json() as Partial<PlaybookTrigger> | undefined;
      if (parsed && typeof parsed === "object") {
        return parsed.kind === "cron" && typeof parsed.cron === "string" ? { field, value: { kind: "cron", cron: parsed.cron.trim() } } : parsed.kind === "manual" ? { field, value: { kind: "manual" } } : undefined;
      }
      return { field, value: { kind: "cron", cron: text.replace(/\s+/g, " ") } };
    }
    case "model":
      return { field, value: value.trim() && value.trim().toLowerCase() !== "default" ? value.trim() : null };
    case "effort": {
      const text = value.trim().toLowerCase();
      if (!text || text === "default") return { field, value: null };
      return (PLAYBOOK_EFFORTS as readonly string[]).includes(text) ? { field, value: text as PlaybookEffort } : undefined;
    }
    case "collectors": {
      const parsed = json();
      const ids = Array.isArray(parsed) ? parsed.map(String) : value.split(",").map((id) => id.trim()).filter(Boolean);
      return { field, value: ids as PlaybookCollectorId[] };
    }
  }
  return undefined;
}

/** Checks that a change keeps the playbook valid (same rules as the edit form). Returns problems, empty when fine. */
export function validateProposedChange(playbook: Playbook, change: PlaybookChange): string[] {
  const next = applyChangeToConfig(snapshotPlaybook(playbook), change);
  const { id: _i, createdAt: _c, updatedAt: _u, templateKey: _t, ...editable } = playbook;
  const errors = validatePlaybookInput({
    ...editable,
    ...next,
    collectors: next.collectors
  } as Parameters<typeof validatePlaybookInput>[0]);
  const unknown = next.collectors.filter((id) => !(PLAYBOOK_COLLECTOR_IDS as readonly string[]).includes(id));
  if (unknown.length) errors.push(`Unknown collectors: ${unknown.join(", ")}.`);
  return errors;
}

function sameChange(a: PlaybookChange, b: PlaybookChange): boolean {
  return a.field === b.field && JSON.stringify(a.value) === JSON.stringify(b.value);
}

export function describeChange(change: PlaybookChange): string {
  switch (change.field) {
    case "promptTemplate":
      return "prompt template";
    case "instructions":
      return "instructions";
    case "budget":
      return `budget to $${change.value.maxBudgetUsd} / ${change.value.maxTurns} turns / ${change.value.timeoutMinutes} min`;
    case "schedule":
      return change.value.kind === "cron" ? `schedule to ${change.value.cron}` : "schedule to manual";
    case "model":
      return `model to ${change.value ?? "default"}`;
    case "effort":
      return `effort to ${change.value ?? "default"}`;
    case "collectors":
      return `collectors to ${change.value.join(", ") || "none"}`;
  }
}

export interface ProposalIntake {
  created: PlaybookProposal[];
  skipped: Array<{ playbookId: string; reason: string }>;
}

/**
 * Turns the reviewer's proposals into stored proposals + playbook_update tasks. At most three per run; one change
 * per playbook; none for a playbook that already has a pending proposal; none that repeat a rejected change;
 * every change must keep the playbook valid. Nothing is applied here.
 */
export function createProposalsFromReport(reviewerRun: PlaybookRun, proposals: ReportedProposal[], allowedPlaybookIds: ReadonlySet<string>): ProposalIntake {
  const intake: ProposalIntake = { created: [], skipped: [] };
  const targeted = new Set<string>();
  for (const reported of proposals) {
    const skip = (reason: string) => intake.skipped.push({ playbookId: reported.playbookId, reason });
    if (intake.created.length >= MAX_PROPOSALS_PER_RUN) {
      skip("more than three proposals in one run");
      continue;
    }
    const playbook = getPlaybook(reported.playbookId);
    if (!playbook || playbook.projectId !== reviewerRun.projectId || !allowedPlaybookIds.has(playbook.id)) {
      skip("not a playbook this review covers");
      continue;
    }
    if (targeted.has(playbook.id)) {
      skip("one proposal per playbook per run");
      continue;
    }
    if (listPlaybookProposals({ playbookId: playbook.id, status: "pending" }).length) {
      skip("a proposal for this playbook is still pending");
      continue;
    }
    if (listPlaybookProposals({ playbookId: playbook.id, status: "rejected" }).some((rejected) => sameChange(rejected.change, reported.change))) {
      skip("the same change was rejected before");
      continue;
    }
    const grade = gradeProposal(reported);
    if (!grade.ok) {
      skip(grade.errors.join(" "));
      continue;
    }
    const problems = validateProposedChange(playbook, reported.change);
    if (problems.length) {
      skip(problems.join(" "));
      continue;
    }
    const rationale = redactText(reported.rationale).trim().slice(0, 4000);
    if (!rationale) {
      skip("a rationale is required");
      continue;
    }
    const before = snapshotPlaybook(playbook);
    if (JSON.stringify(applyChangeToConfig(before, reported.change)) === JSON.stringify(before)) {
      skip("the change does not alter the playbook");
      continue;
    }
    const created = createPlaybookProposal({
      playbookId: playbook.id,
      sourceRunId: reviewerRun.id,
      change: reported.change,
      rationale,
      grade: grade.grade,
      description: oneLine(`Playbook "${playbook.name}": change ${describeChange(reported.change)}`, 200),
      proposedChange: `Change ${describeChange(reported.change)} of "${playbook.name}" (priority ${grade.grade.priority}). Open the task to see the diff.`
    });
    if (created) {
      targeted.add(playbook.id);
      intake.created.push(created.proposal);
    }
  }
  if (intake.created.length || intake.skipped.length) {
    logger.info("proposals processed", { runId: reviewerRun.id, projectId: reviewerRun.projectId, created: intake.created.length, skipped: intake.skipped });
  }
  return intake;
}

export type DecisionResult = { ok: true; proposal: PlaybookProposal } | { ok: false; error: string; /** Set when there are several problems; `error` joins them. */ errors?: string[] };

function refused(problems: string[]): DecisionResult {
  return { ok: false, error: problems.join(" "), ...(problems.length > 1 ? { errors: problems } : {}) };
}

/** True when the app's rule says the proposal makes its playbook cost more than it does now (`proposalRaisesSpend`). */
export function proposalRaisesCost(proposal: PlaybookProposal): boolean {
  const playbook = getPlaybook(proposal.playbookId);
  if (!playbook) return false;
  const { maxBudgetUsd, maxTurns, timeoutMinutes } = playbook.budget;
  return proposalRaisesSpend(proposal.change, { budgetMaxUsd: maxBudgetUsd, maxTurns, timeoutMinutes, trigger: playbook.trigger });
}

/**
 * Who decided on a proposal. The autopilot acts under a person's account, so the account alone does not tell. Left out,
 * it counts as automatic.
 */
export type ProposalDecider = "answered" | "automatic";

/** Approval applies the change as a new version (author "proposal:<id>") and marks the task deployed. */
export function approveProposal(proposalId: string, userId: string, decider: ProposalDecider = "automatic"): DecisionResult {
  const proposal = getPlaybookProposal(proposalId);
  if (!proposal) return { ok: false, error: "Proposal not found." };
  if (proposal.status !== "pending") return { ok: false, error: `This proposal was already ${proposal.status}.` };
  const playbook = getPlaybook(proposal.playbookId);
  if (!playbook) return { ok: false, error: "The playbook no longer exists." };
  // Checked again here: the playbook may have changed since the question was answered, and scripts call this directly.
  if ((decider !== "answered" || isNonPersonAccount(userId)) && proposalRaisesCost(proposal)) return { ok: false, error: ONLY_PERSON_RAISES_COST };
  const problems = validateProposedChange(playbook, proposal.change);
  if (problems.length) return refused(problems);
  const config = applyChangeToConfig(snapshotPlaybook(playbook), proposal.change);
  const result = applyPlaybookConfig(playbook.id, config, { author: `proposal:${proposal.id}`, note: oneLine(`Proposal ${proposal.id}: ${proposal.rationale}`, 300) });
  if (!result?.ok) return result ? refused(result.errors) : { ok: false, error: "The playbook no longer exists." };
  const updated = updatePlaybookProposal(proposal.id, {
    status: "approved",
    appliedVersion: getCurrentPlaybookVersionNumber(playbook.id),
    appliedAt: new Date().toISOString(),
    decidedByUserId: userId
  });
  updateImprovementTaskStatus(proposal.taskId, "deployed");
  logger.info("proposal approved", { proposalId, playbookId: playbook.id, projectId: playbook.projectId, userId, version: updated?.appliedVersion });
  return { ok: true, proposal: updated! };
}

/** Rejection needs a reason: the reviewer reads it next time so it does not propose the same thing again. */
export function rejectProposal(proposalId: string, userId: string, reason: string): DecisionResult {
  const proposal = getPlaybookProposal(proposalId);
  if (!proposal) return { ok: false, error: "Proposal not found." };
  if (proposal.status !== "pending") return { ok: false, error: `This proposal was already ${proposal.status}.` };
  const text = reason.replace(/\s+/g, " ").trim().slice(0, 1000);
  if (!text) return { ok: false, error: "A reason is required." };
  const updated = updatePlaybookProposal(proposal.id, { status: "rejected", rejectionReason: redactText(text), decidedByUserId: userId });
  updateImprovementTaskStatus(proposal.taskId, "rejected");
  logger.info("proposal rejected", { proposalId, playbookId: proposal.playbookId, projectId: proposal.projectId, userId });
  return { ok: true, proposal: updated! };
}

export function proposalDiff(proposal: PlaybookProposal) {
  const playbook = getPlaybook(proposal.playbookId);
  return playbook ? diffForChange(snapshotPlaybook(playbook), proposal.change) : [];
}

// ---------------------------------------------------------------------------
// Outcome check
// ---------------------------------------------------------------------------

export interface WindowStats {
  runs: number;
  graded: number;
  avgOverall?: number;
  completionRate?: number;
  avgCostShare?: number;
  dismissedShare?: number;
}

export type OutcomeVerdict = "helped" | "no_change" | "worse" | "pending";

export interface OutcomeComparison {
  proposalId: string;
  playbookId: string;
  appliedVersion: number;
  before: WindowStats;
  after: WindowStats;
  verdict: OutcomeVerdict;
  /** Set when the verdict is "worse": the version to restore. */
  recommendRestoreVersion?: number;
  reasons: string[];
}

export const OUTCOME_WINDOW = 5;
export const OUTCOME_MIN_AFTER = 2;

function mean(values: number[]): number | undefined {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
}

export function windowStats(runs: PlaybookRun[], dismissedShareOf: (run: PlaybookRun) => number | undefined, costShareOf: (run: PlaybookRun) => number | undefined): WindowStats {
  const finished = runs.filter((run) => run.status !== "queued" && run.status !== "running");
  return {
    runs: finished.length,
    graded: finished.filter((run) => run.grade).length,
    avgOverall: mean(finished.flatMap((run) => (run.grade ? [run.grade.overall] : []))),
    completionRate: finished.length ? finished.filter((run) => run.status === "completed").length / finished.length : undefined,
    avgCostShare: mean(finished.flatMap((run) => costShareOf(run) ?? [])),
    dismissedShare: mean(finished.flatMap((run) => dismissedShareOf(run) ?? []))
  };
}

/**
 * Compares the runs before an applied proposal's version with the runs on it. Needs at least two finished runs after
 * the change; "worse" recommends restoring the version that preceded it.
 */
export function compareProposalOutcome(
  proposal: PlaybookProposal,
  signalsOf: (run: PlaybookRun) => { dismissedShare?: number; costShareOfBudget?: number }
): OutcomeComparison | undefined {
  if (proposal.status !== "approved" || proposal.appliedVersion === undefined) {
    return undefined;
  }
  const appliedVersion = proposal.appliedVersion;
  const before = listFinishedPlaybookRunsByVersion(proposal.playbookId, appliedVersion, false, OUTCOME_WINDOW);
  const after = listFinishedPlaybookRunsByVersion(proposal.playbookId, appliedVersion, true, OUTCOME_WINDOW);
  const stats = (set: PlaybookRun[]) => windowStats(set, (run) => signalsOf(run).dismissedShare, (run) => signalsOf(run).costShareOfBudget);
  const b = stats(before);
  const a = stats(after);
  const base = { proposalId: proposal.id, playbookId: proposal.playbookId, appliedVersion, before: b, after: a };
  if (a.runs < OUTCOME_MIN_AFTER || b.runs < 1) {
    return { ...base, verdict: "pending", reasons: [`Needs at least ${OUTCOME_MIN_AFTER} finished runs after the change and 1 before (have ${a.runs} / ${b.runs}).`] };
  }

  const reasons: string[] = [];
  let score = 0;
  if (a.avgOverall !== undefined && b.avgOverall !== undefined) {
    const delta = a.avgOverall - b.avgOverall;
    if (Math.abs(delta) >= 0.5) {
      score += Math.sign(delta) * 2;
      reasons.push(`average overall grade ${b.avgOverall.toFixed(1)} → ${a.avgOverall.toFixed(1)}`);
    }
  }
  if (a.completionRate !== undefined && b.completionRate !== undefined) {
    const delta = a.completionRate - b.completionRate;
    if (Math.abs(delta) >= 0.25) {
      score += Math.sign(delta) * 2;
      reasons.push(`completion rate ${Math.round(b.completionRate * 100)}% → ${Math.round(a.completionRate * 100)}%`);
    }
  }
  if (a.dismissedShare !== undefined && b.dismissedShare !== undefined) {
    const delta = b.dismissedShare - a.dismissedShare;
    if (Math.abs(delta) >= 0.25) {
      score += Math.sign(delta);
      reasons.push(`dismissed attention items ${Math.round(b.dismissedShare * 100)}% → ${Math.round(a.dismissedShare * 100)}%`);
    }
  }
  if (a.avgCostShare !== undefined && b.avgCostShare !== undefined) {
    const delta = b.avgCostShare - a.avgCostShare;
    if (Math.abs(delta) >= 0.25) {
      score += Math.sign(delta);
      reasons.push(`cost share of budget ${Math.round(b.avgCostShare * 100)}% → ${Math.round(a.avgCostShare * 100)}%`);
    }
  }
  const verdict: OutcomeVerdict = score >= 2 ? "helped" : score <= -2 ? "worse" : "no_change";
  return {
    ...base,
    verdict,
    recommendRestoreVersion: verdict === "worse" ? appliedVersion - 1 : undefined,
    reasons: reasons.length ? reasons : ["No meaningful difference in grades or signals."]
  };
}

/**
 * The outcome comparison, kept on the proposal (`outcomeCheck`). Saved only when the verdict, the numbers or the reasons
 * changed, so reading a page does not keep writing, and a stored final verdict is never replaced with "pending" (older
 * runs can leave the window or be deleted): the stored one is then returned.
 */
export function checkProposalOutcome(
  proposal: PlaybookProposal,
  signalsOf: Parameters<typeof compareProposalOutcome>[1],
  now: Date = new Date()
): OutcomeComparison | undefined {
  const comparison = compareProposalOutcome(proposal, signalsOf);
  if (!comparison) return undefined;
  const stored = getPlaybookProposal(proposal.id)?.outcomeCheck;
  if (stored) {
    const { checkedAt: _checkedAt, ...previous } = stored;
    if (comparison.verdict === "pending" && previous.verdict !== "pending") return previous;
    const judged = (value: OutcomeComparison) => JSON.stringify([value.appliedVersion, value.verdict, value.recommendRestoreVersion, value.before, value.after, value.reasons]);
    if (judged(previous) === judged(comparison)) return comparison;
  }
  updatePlaybookProposal(proposal.id, { outcomeCheck: { ...comparison, checkedAt: now.toISOString() } });
  return comparison;
}
