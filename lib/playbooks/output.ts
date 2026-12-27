import { autoUpdateDigestLines } from "@/lib/auto-update/digest";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { detectHardStops, HARD_STOPS } from "@/lib/autonomy/policy";
import { carriedAcceptanceDigestLines, markCarriedAcceptancesListed } from "@/lib/autonomy/skipped-questions";
import { getLogger } from "@/lib/logging/logger";
import {
  APP_DIGEST_RECOMMENDATION,
  createAttentionItem,
  createDocumentationTask,
  createImprovementTaskFromPlaybook,
  getFeedback,
  updateFeedbackStatus
} from "@/lib/mock-db";
import { askWords } from "@/lib/playbooks/ask-words";
import { describeDocChange } from "@/lib/playbooks/doc-change";
import { countOwnerTask, FINDING_LEVELS, findingLevel, findLeftOut, leaveOut, mustBeFiled, ownerTasksLeft, ownerTasksPerDay, readLevel, settleLeftOut } from "@/lib/playbooks/filing-cap";
import type { FindingLevel } from "@/lib/playbooks/filing-cap";
import { normalizeRepoPath } from "@/lib/playbooks/ownership";
import { OWNER_TASK_LABELS, QUALITY_MANAGER_TEMPLATE_KEY, UX_DESIGNER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { rollUpNotices } from "@/lib/notices/rollup";
import { applyReviewerGrades, reviewTargetsOf } from "@/lib/playbooks/grading";
import { createProposalsFromReport } from "@/lib/playbooks/proposals";
import { markProfileLooseningsListed, profileLooseningDigestLines } from "@/lib/playbooks/profile-digest";
import { supervisionDigestLines } from "@/lib/playbooks/supervision-metrics";
import { redactText, withAgentText } from "@/lib/playbooks/text";
import { teamManagerDigestLines } from "@/lib/team-manager/digest";
import { MAX_NEW_TASKS } from "@/lib/workflows/owners-review/data";
import { droppedDigestLines } from "@/lib/workflows/owners-review/dropped";
import type { AttentionItem, ImprovementTask, Playbook, PlaybookFinding, PlaybookReport, PlaybookRun } from "@/lib/types";

const MAX_ATTENTION_ITEMS_PER_RUN = 10;
const logger = getLogger("playbooks.output");

function ownerLabels(playbook: Pick<Playbook, "templateKey">): string[] | undefined {
  const label = playbook.templateKey ? OWNER_TASK_LABELS[playbook.templateKey] : undefined;
  return label ? [label] : undefined;
}
/**
 * The UX Designer's and Quality Manager's findings carry their severity as the task's priority; others set none. "high" is
 * not a severity (`severityOf` in lib/playbooks/schema.ts), so it gives no priority of its own: a higher one could pass a
 * project's threshold and start work that a person was asked about before that rating existed.
 */
const SEVERITY_PRIORITY: Record<AttentionItem["severity"], number> = { critical: 80, warning: 60, info: 40 };
const mostSeriousFirst = (a: PlaybookFinding, b: PlaybookFinding) => FINDING_LEVELS.indexOf(findingLevel(a)) - FINDING_LEVELS.indexOf(findingLevel(b));
const DIGEST_PREFIX = "Daily digest";

/**
 * A repository file and line, such as `lib/a.ts:12`. A match may not start inside a longer path or address; the path is
 * then checked to stay inside the repository. The file is not opened: this checks that evidence is there, not that it is true.
 */
const FILE_LINE = /(?<![\w./\\:@-])((?:[\w@.()[\]-]+\/)*[\w@.()[\]-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|sh|yml|yaml|css|sql|toml|py)):[1-9]\d{0,6}(?!\w)/g;

export function citesFileLine(text: string): boolean {
  return [...text.matchAll(FILE_LINE)].some((match) => normalizeRepoPath(match[1]) !== undefined);
}

/** The app asks for these tasks itself, so none is owner-approved; one that names a risk also asks before it starts. */
export function askForRisk(text: string): ImprovementTask["askBeforeStart"] {
  const categories = detectHardStops(text);
  const words = askWords(text);
  const reasons = [
    categories.length ? `It names a safety topic (${categories.map((category) => HARD_STOPS[category].toLowerCase()).join("; ")}).` : "",
    words.length ? `Its text mentions ${words.join(", ")}.` : ""
  ].filter(Boolean);
  return reasons.length ? { reason: reasons.join(" "), categories } : undefined;
}

/** For an owner-approved task: what the dispatcher asks about when it reads the task's title and proposed change. */
function askForSafetyTopic(text: string): ImprovementTask["askBeforeStart"] {
  const categories = detectHardStops(text);
  return categories.length ? { reason: `It names a safety topic (${categories.map((category) => HARD_STOPS[category].toLowerCase()).join("; ")}).`, categories } : undefined;
}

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
  const loosened = isOrchestrator ? profileLooseningDigestLines(playbook.projectId, now) : [];
  const carried = isOrchestrator ? carriedAcceptanceDigestLines(playbook.projectId, now) : [];
  const measures = isOrchestrator ? [...supervisionDigestLines(playbook.projectId, now), ...loosened, ...teamManagerDigestLines(playbook.projectId, now), ...droppedDigestLines(playbook.projectId, now), ...carried, ...autoUpdateDigestLines(playbook.projectId, now)] : [];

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
      detail: isDigest ? withAgentText(measures, [finding.detail, finding.recommendation && `Advice: ${finding.recommendation}`].filter(Boolean).join("\n\n")) : finding.detail,
      recommendation: isDigest ? APP_DIGEST_RECOMMENDATION : finding.recommendation,
      link,
      sourceRunId: run.id,
      sourcePlaybookId: playbook.id,
      appNotice: isDigest,
      high: finding.high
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
      detail: withAgentText([...measures, `Health: ${report.health}. Findings: ${counts.attention ?? 0} need attention, ${counts.improvement ?? 0} improvements, ${counts.info ?? 0} informational.`], report.summary),
      recommendation: APP_DIGEST_RECOMMENDATION,
      link,
      sourceRunId: run.id,
      sourcePlaybookId: playbook.id,
      appNotice: true
    });
    applied.attentionItems += 1;
  }

  rollUpNotices(playbook.projectId, playbook.id, now);

  // Only once a digest that lists them has been written.
  if (loosened.length) markProfileLooseningsListed(playbook.projectId, now);
  if (isOrchestrator) markCarriedAcceptancesListed(playbook.projectId, now);

  // The orchestrator advises on the queue ("approve X next"); its suggestions belong in the digest, not as new
  // tasks about tasks. Other playbooks' improvement findings become queued tasks.
  const quality = playbook.templateKey === QUALITY_MANAGER_TEMPLATE_KEY;
  let improvements = report.findings.filter((candidate) => candidate.kind === "improvement" && !isOrchestrator);
  let uncited: PlaybookFinding[] = [];
  if (quality) {
    const cited = improvements.filter((finding) => citesFileLine(`${finding.title}\n${finding.detail}\n${finding.recommendation}`));
    uncited = improvements.filter((finding) => !cited.includes(finding));
    if (cited.length < improvements.length) {
      logger.info("quality findings without a file and line dropped", { projectId: playbook.projectId, playbookId: playbook.id, runId: run.id, dropped: improvements.length - cited.length });
    }
    // Most severe first, so the cap drops the least severe.
    improvements = cited.sort(mostSeriousFirst);
  }
  // An owner's scheduled review files at most what is left of the project's daily number, the most serious first. A high
  // or critical finding does not wait for that number. What gets no task is listed for the owners' next reviews.
  const daily = Boolean(playbook.owner) && run.trigger !== "manual";
  if (daily) improvements = [...improvements].sort(mostSeriousFirst);
  const mayFile = () => !daily || ownerTasksLeft(playbook.projectId, now) > 0;
  const filed = (task: ImprovementTask | undefined) => {
    if (!task) return;
    applied.improvementTasks += 1;
    if (daily) countOwnerTask(playbook.projectId, now);
  };
  let notFiled = 0;
  const leave = (title: string, detail: string, recommendation: string, level: FindingLevel) => {
    const askBeforeStart = quality ? askForRisk(`${title}\n${detail}\n${recommendation}`) : askForSafetyTopic(`${title}\n${recommendation}`);
    if (leaveOut(playbook.projectId, { title, detail, recommendation, level, ownerId: playbook.id, owner: playbook.name, runId: run.id, askBeforeStart }, now)) notFiled += 1;
  };
  // Raised again, but without a file and line: that is no judgement that it is settled, so a serious one stays listed.
  for (const finding of uncited) {
    if (mustBeFiled(findingLevel(finding)) && findLeftOut(playbook.projectId, finding.title)) leave(finding.title, finding.detail, finding.recommendation, findingLevel(finding));
  }
  // The documentation task below counts in the cap too, so it keeps one place.
  const cap = MAX_NEW_TASKS - (playbook.owner && report.proposedDocChange ? 1 : 0);
  for (const finding of improvements) {
    const level = findingLevel(finding);
    if ((quality && applied.improvementTasks >= cap) || (!mustBeFiled(level) && !mayFile())) {
      leave(finding.title, finding.detail, finding.recommendation, level);
      continue;
    }
    const askBeforeStart = quality ? askForRisk(`${finding.title}\n${finding.detail}\n${finding.recommendation}`) : undefined;
    const task = createImprovementTaskFromPlaybook({
      projectId: playbook.projectId,
      runId: run.id,
      title: finding.title,
      detail: finding.detail,
      recommendation: finding.recommendation,
      ...(playbook.owner && !quality ? { ownerPlaybookId: playbook.id } : {}),
      ...(playbook.owner ? { labels: ownerLabels(playbook) } : {}),
      ...(quality || playbook.templateKey === UX_DESIGNER_TEMPLATE_KEY ? { priority: SEVERITY_PRIORITY[finding.severity] ?? SEVERITY_PRIORITY.info } : {}),
      askBeforeStart: askBeforeStart ?? (playbook.owner ? findLeftOut(playbook.projectId, finding.title)?.askBeforeStart : undefined)
    });
    if (playbook.owner && task) settleLeftOut(playbook.projectId, finding.title, playbook.id);
    filed(task);
  }

  // An owner changes its own documents through an owner-approved documentation task (reviewed by the owner afterwards).
  if (playbook.owner && report.proposedDocChange) {
    const change = report.proposedDocChange;
    const title = `Update ${playbook.name} documents: ${change.reason.split("\n")[0].slice(0, 120)}`;
    if (!mayFile()) {
      leave(title, change.reason, `Propose the document change again: ${change.files.map((file) => file.path).join(", ")}`, "info");
    } else {
      const task = createDocumentationTask({
        projectId: playbook.projectId,
        ownerPlaybookId: playbook.id,
        runId: run.id,
        title,
        proposedChange: describeDocChange(change),
        docChange: change,
        labels: ownerLabels(playbook),
        ...(quality ? { ownerApproved: false } : {})
      });
      filed(task);
      if (task) settleLeftOut(playbook.projectId, title, playbook.id);
    }
  }
  if (notFiled) {
    logger.info("owner findings over a limit not queued", { projectId: playbook.projectId, playbookId: playbook.id, runId: run.id, notFiled });
    recordAutopilotEvent({
      projectId: playbook.projectId,
      ruleId: "task_dispatch",
      kind: "automatic",
      summary: `Did not queue ${notFiled} finding${notFiled === 1 ? "" : "s"} of ${playbook.name}`,
      outcome: `The owners' own reviews may add ${ownerTasksPerDay()} tasks a day, and one run at most ${MAX_NEW_TASKS}. They are listed for the owners' next reviews, which can file them if they still hold.`,
      refs: { runId: run.id }
    });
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

/**
 * A failed or stopped run must not go unnoticed: raise one attention item (the orchestrator's takes the digest's place,
 * with the digest's `appLines`). The message can quote what the model answered.
 */
export function raiseRunFailure(playbook: Playbook, run: PlaybookRun, message: string, now: Date = new Date(), appLines: readonly string[] = []): void {
  const isOrchestrator = playbook.category === "orchestrator";
  createAttentionItem({
    projectId: playbook.projectId,
    severity: "warning",
    title: isOrchestrator ? digestTitle(now) : `Playbook run did not finish: ${playbook.name}`,
    detail: withAgentText([...appLines, isOrchestrator ? "The daily orchestrator did not produce a digest." : "The run did not finish."], message),
    recommendation: "Open the run to see what happened. If it was cut off, a person decides whether to raise the budget, timeout or turn limit.",
    link: runLink(playbook, run),
    sourceRunId: run.id,
    sourcePlaybookId: playbook.id,
    appNotice: true
  });
}
