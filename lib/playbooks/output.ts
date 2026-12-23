import { createAttentionItem, createDocumentationTask, createImprovementTaskFromPlaybook, getFeedback, updateFeedbackStatus } from "@/lib/mock-db";
import { describeDocChange } from "@/lib/playbooks/doc-change";
import { OWNER_TASK_LABELS, UX_DESIGNER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { applyReviewerGrades, reviewTargetsOf } from "@/lib/playbooks/grading";
import { createProposalsFromReport } from "@/lib/playbooks/proposals";
import { supervisionDigestLines } from "@/lib/playbooks/supervision-metrics";
import { redactText } from "@/lib/playbooks/text";
import type { AttentionItem, Playbook, PlaybookReport, PlaybookRun } from "@/lib/types";

const MAX_ATTENTION_ITEMS_PER_RUN = 10;

function ownerLabels(playbook: Pick<Playbook, "templateKey">): string[] | undefined {
  const label = playbook.templateKey ? OWNER_TASK_LABELS[playbook.templateKey] : undefined;
  return label ? [label] : undefined;
}
/** The UX Designer's findings carry their severity as the task's priority; other playbooks set none. */
const UX_PRIORITY: Record<AttentionItem["severity"], number> = { critical: 80, warning: 60, info: 40 };
const DIGEST_PREFIX = "Daily digest";

export function digestTitle(date: Date): string {
  return `${DIGEST_PREFIX} — ${date.toISOString().slice(0, 10)}`;
}

function runLink(playbook: Pick<Playbook, "id">, run: Pick<PlaybookRun, "id">): string {
  return `/playbooks/${playbook.id}?run=${run.id}`;
}

const HEALTH_SEVERITY: Record<PlaybookReport["health"], AttentionItem["severity"]> = {
  ok: "info",
  degraded: "warning",
  failing: "critical"
};

export interface AppliedOutput {
  attentionItems: number;
  improvementTasks: number;
  gradesApplied?: number;
  proposalsCreated?: number;
  feedbackTriaged?: number;
}

/**
 * Maps a validated report to its side effects: "attention" findings become de-duplicated attention items,
 * "improvement" findings become queued improvement tasks (de-duplicated by title against open tasks),
 * "info" stays in the stored report. The orchestrator always yields one dated "Daily digest" item.
 */
export function applyPlaybookReport(playbook: Playbook, run: PlaybookRun, report: PlaybookReport, now: Date = new Date()): AppliedOutput {
  const applied: AppliedOutput = { attentionItems: 0, improvementTasks: 0 };
  const isOrchestrator = playbook.category === "orchestrator";
  const link = runLink(playbook, run);
  let digestWritten = false;
  // Computed here, so installed orchestrators report them without a change to their prompts.
  const measures = isOrchestrator ? supervisionDigestLines(playbook.projectId, now) : [];
  const withMeasures = (detail: string) => (measures.length ? `${detail}\n\n${measures.join("\n")}` : detail);

  const attentionFindings = report.findings.filter((finding) => finding.kind === "attention");
  for (const finding of attentionFindings.slice(0, MAX_ATTENTION_ITEMS_PER_RUN)) {
    const isDigest = isOrchestrator && finding.title.trim().toLowerCase().startsWith(DIGEST_PREFIX.toLowerCase());
    if (isDigest && digestWritten) {
      continue;
    }
    createAttentionItem({
      projectId: playbook.projectId,
      severity: finding.severity,
      title: isDigest ? digestTitle(now) : finding.title,
      detail: isDigest ? withMeasures(finding.detail) : finding.detail,
      recommendation: finding.recommendation,
      link,
      sourceRunId: run.id,
      sourcePlaybookId: playbook.id
    });
    digestWritten ||= isDigest;
    applied.attentionItems += 1;
  }

  if (isOrchestrator && !digestWritten) {
    const counts = report.findings.reduce<Record<string, number>>((acc, finding) => ({ ...acc, [finding.kind]: (acc[finding.kind] ?? 0) + 1 }), {});
    createAttentionItem({
      projectId: playbook.projectId,
      severity: HEALTH_SEVERITY[report.health],
      title: digestTitle(now),
      detail: withMeasures(`${report.summary}\n\nHealth: ${report.health}. Findings: ${counts.attention ?? 0} need attention, ${counts.improvement ?? 0} improvements, ${counts.info ?? 0} informational.`),
      recommendation: "Open the run report for the details.",
      link,
      sourceRunId: run.id,
      sourcePlaybookId: playbook.id
    });
    applied.attentionItems += 1;
  }

  // The orchestrator advises on the queue ("approve X next"); its suggestions belong in the digest, not as new
  // tasks about tasks. Other playbooks' improvement findings become queued tasks.
  for (const finding of report.findings.filter((candidate) => candidate.kind === "improvement" && !isOrchestrator)) {
    const task = createImprovementTaskFromPlaybook({
      projectId: playbook.projectId,
      runId: run.id,
      title: finding.title,
      detail: finding.detail,
      recommendation: finding.recommendation,
      ...(playbook.owner ? { ownerPlaybookId: playbook.id, labels: ownerLabels(playbook) } : {}),
      ...(playbook.templateKey === UX_DESIGNER_TEMPLATE_KEY ? { priority: UX_PRIORITY[finding.severity] } : {})
    });
    if (task) {
      applied.improvementTasks += 1;
    }
  }

  // An owner changes its own documents through an owner-approved documentation task (reviewed by the owner afterwards).
  if (playbook.owner && report.proposedDocChange) {
    const task = createDocumentationTask({
      projectId: playbook.projectId,
      ownerPlaybookId: playbook.id,
      runId: run.id,
      title: `Update ${playbook.name} documents: ${report.proposedDocChange.reason.split("\n")[0].slice(0, 120)}`,
      proposedChange: describeDocChange(report.proposedDocChange),
      docChange: report.proposedDocChange,
      labels: ownerLabels(playbook)
    });
    if (task) {
      applied.improvementTasks += 1;
    }
  }

  // Reviewer output: only playbooks that have the review collector may grade runs or propose changes.
  if (playbook.collectors.includes("playbook_review")) {
    const allowed = new Set(reviewTargetsOf(playbook).map((target) => target.id));
    if (report.grades?.length) {
      applied.gradesApplied = applyReviewerGrades(run, report.grades, allowed).applied;
    }
    if (report.proposals?.length) {
      applied.proposalsCreated = createProposalsFromReport(run, report.proposals, allowed).created.length;
    }
  }
  // Triage output: mark the project's new application feedback as triaged with its theme.
  if (playbook.collectors.includes("feedback") && report.triage?.length) {
    let triaged = 0;
    for (const item of report.triage) {
      const feedback = getFeedback(item.feedbackId);
      if (feedback && feedback.projectId === playbook.projectId && feedback.status === "new" && feedback.subjectType !== "playbook_run") {
        updateFeedbackStatus(feedback.id, "triaged", redactText(item.theme).slice(0, 120));
        triaged += 1;
      }
    }
    applied.feedbackTriaged = triaged;
  }
  return applied;
}

/** A failed or stopped run must not go unnoticed: raise one attention item (the orchestrator's takes the digest's place). */
export function raiseRunFailure(playbook: Playbook, run: PlaybookRun, message: string, now: Date = new Date()): void {
  const isOrchestrator = playbook.category === "orchestrator";
  createAttentionItem({
    projectId: playbook.projectId,
    severity: "warning",
    title: isOrchestrator ? digestTitle(now) : `Playbook run did not finish: ${playbook.name}`,
    detail: isOrchestrator ? `The daily orchestrator did not produce a digest. ${message}` : message,
    recommendation: "Open the run to see what happened; raise the budget or timeout if it was cut off.",
    link: runLink(playbook, run),
    sourceRunId: run.id,
    sourcePlaybookId: playbook.id
  });
}
