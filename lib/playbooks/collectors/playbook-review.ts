import {
  getCurrentPlaybookVersionNumber,
  getPlaybookRun,
  listAttentionItems,
  listFeedback,
  listPlaybookProposals,
  listPlaybookRuns,
  listReferenceExamples
} from "@/lib/mock-db";
import { GRADE_CRITERION_LABELS, reviewTargetsOf } from "@/lib/playbooks/grading";
import { compareProposalOutcome, describeChange } from "@/lib/playbooks/proposals";
import { computeRunSignals, describeSignals } from "@/lib/playbooks/signals";
import { capText, oneLine, redactText } from "@/lib/playbooks/text";
import { cycleRunsOf } from "@/lib/workflows/cycle";
import { GRADE_CRITERIA } from "@/lib/types";
import type { Playbook, PlaybookRun } from "@/lib/types";
import { COLLECTOR_MAX_CHARS_BY_ID } from "./types";
import type { CollectorContext } from "./types";

export const REVIEW_RUNS_PER_PLAYBOOK = 5;
const TEXT_FIELD_CAP = 3000;
const REPORT_CAP = 500;

function describeGrade(run: PlaybookRun): string {
  if (!run.grade) return "UNGRADED";
  const scores = GRADE_CRITERIA.map((criterion) => `${GRADE_CRITERION_LABELS[criterion]} ${run.grade!.scores[criterion]}`).join(", ");
  return `grade ${run.grade.overall}/5 by ${run.grade.gradedBy} (${scores}): ${oneLine(run.grade.justification, 200)}`;
}

function describeConfig(playbook: Playbook): string {
  const schedule = playbook.trigger.kind === "cron" ? `cron ${playbook.trigger.cron} UTC` : "manual";
  return `${schedule}; budget $${playbook.budget.maxBudgetUsd} / ${playbook.budget.maxTurns} turns / ${playbook.budget.timeoutMinutes} min; model ${playbook.model ?? "default"}; effort ${playbook.effort ?? "default"}; collectors ${playbook.collectors.join(", ") || "none"}; window ${playbook.windowHours}h`;
}

function textField(label: string, value: string): string {
  const redacted = redactText(value);
  return redacted.length > TEXT_FIELD_CAP
    ? `${label} (TRUNCATED to ${TEXT_FIELD_CAP} of ${redacted.length} characters; do not propose a full replacement of it):\n${redacted.slice(0, TEXT_FIELD_CAP)}`
    : `${label}:\n${redacted}`;
}

function reviewPlaybook(playbook: Playbook): string {
  const version = getCurrentPlaybookVersionNumber(playbook.id);
  const lines: string[] = [
    `### ${playbook.name} — id ${playbook.id}, ${playbook.category}, ${playbook.enabled ? "enabled" : "disabled"}, version ${version}`,
    describeConfig(playbook)
  ];

  const proposals = listPlaybookProposals({ playbookId: playbook.id });
  const pending = proposals.filter((proposal) => proposal.status === "pending");
  if (pending.length) {
    for (const proposal of pending) {
      lines.push(`PENDING proposal ${proposal.id} (${describeChange(proposal.change)}, priority ${proposal.grade.priority}): do NOT propose anything for this playbook until it is decided.`);
    }
  } else {
    lines.push(textField("instructions", playbook.instructions), textField("prompt template", playbook.promptTemplate));
  }

  const runs = listPlaybookRuns(playbook.id).filter((run) => run.status !== "queued" && run.status !== "running");
  const recent = runs.slice(0, REVIEW_RUNS_PER_PLAYBOOK);
  if (!recent.length) {
    lines.push("No finished runs yet.");
  }
  for (const run of recent) {
    const signals = computeRunSignals(run, playbook);
    lines.push(`- run ${run.id} v${run.versionNumber ?? 1} ${run.status} ${run.finishedAt?.slice(0, 16) ?? run.queuedAt.slice(0, 16)}: ${describeSignals(signals)}; ${describeGrade(run)}`);
    if (run.error) lines.push(`    error: ${oneLine(run.error, 200)}`);
    if (run.report) {
      lines.push(`    report (${run.report.health}): ${oneLine(run.report.summary, REPORT_CAP)}`);
      const titles = run.report.findings.slice(0, 6).map((finding) => `[${finding.kind}/${finding.severity}] ${oneLine(finding.title, 100)}`);
      if (titles.length) lines.push(`    findings: ${titles.join("; ")}`);
    }
    const items = listAttentionItems({ projectIds: [run.projectId] }).filter((item) => item.sourceRunId === run.id);
    if (items.length) {
      lines.push(`    attention items: ${items.map((item) => `${item.status}: ${oneLine(item.title, 80)}`).join("; ")}`);
    }
  }

  const runIds = new Set(recent.map((run) => run.id));
  const feedback = listFeedback({ subjectType: "playbook_run" }).filter((item) => runIds.has(item.subjectId));
  for (const item of feedback.slice(0, 6)) {
    lines.push(`- feedback ${item.id} on run ${item.subjectId} [${item.rating}]${item.comment ? `: ${oneLine(item.comment, 300)}` : ""}`);
  }

  for (const example of listReferenceExamples(playbook.id).slice(0, 3)) {
    const run = getPlaybookRun(example.runId);
    lines.push(`- reference example (${example.kind}) run ${example.runId}: ${oneLine(example.note, 200)}${run?.report ? ` — summary: ${oneLine(run.report.summary, 300)}` : ""}`);
  }

  for (const rejected of proposals.filter((proposal) => proposal.status === "rejected").slice(0, 3)) {
    lines.push(`- REJECTED earlier, do not re-propose: ${describeChange(rejected.change)} — reason: ${oneLine(rejected.rejectionReason ?? "none given", 200)}`);
  }
  for (const applied of proposals.filter((proposal) => proposal.status === "approved").slice(0, 2)) {
    const comparison = compareProposalOutcome(applied, (run) => computeRunSignals(run, playbook));
    if (comparison) {
      lines.push(
        `- applied proposal ${applied.id} (${describeChange(applied.change)}, now version ${comparison.appliedVersion}): outcome ${comparison.verdict.toUpperCase()} — ${comparison.reasons.join("; ")}` +
          `${comparison.recommendRestoreVersion ? ` — RECOMMEND restoring version ${comparison.recommendRestoreVersion}` : ""}`
      );
    }
  }
  return lines.join("\n");
}

/**
 * Everything the Playbook Reviewer needs about its target playbooks (all, a category or a list of ids). The reviewer
 * itself and the orchestrator are targets like any other. Redacted, capped per playbook and in total.
 */
export function collectPlaybookReview(context: CollectorContext): string {
  const reviewer = { id: context.playbook.id, projectId: context.project.id, reviewTargets: context.playbook.reviewTargets };
  const targets = reviewTargetsOf(reviewer);
  if (!targets.length) {
    return "No playbook matches this review's target selector.";
  }
  const total = COLLECTOR_MAX_CHARS_BY_ID.playbook_review ?? 24_000;
  const perPlaybook = Math.max(1200, Math.floor((total - 800) / targets.length));
  const sections = targets.map((playbook) => capText(reviewPlaybook(playbook), perPlaybook, `${playbook.name} review data`));
  const cycle = context.cycle ? cycleRunsOf(context.cycle.runId) : undefined;
  const today = cycle
    ? [`Grade today's runs first: ${[...cycle.runs.values()].map((run) => run.id).join(", ") || "none"}.${cycle.missing.length ? ` Missing today: ${cycle.missing.join("; ")}.` : ""}`]
    : [];
  return [`Reviewing ${targets.length} playbook(s). "UNGRADED" runs need a grade from you.`, ...today, ...sections].join("\n\n");
}
