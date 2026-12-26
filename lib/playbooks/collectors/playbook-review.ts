import {
  getCurrentPlaybookVersionNumber,
  getPlaybookRun,
  listAttentionItems,
  listFeedback,
  listPlaybookProposals,
  listPlaybookRuns,
  listReferenceExamples
} from "@/lib/mock-db";
import { findingLevel } from "@/lib/playbooks/filing-cap";
import { GRADE_CRITERION_LABELS, reviewTargetsOf } from "@/lib/playbooks/grading";
import { checkProposalOutcome, describeChange } from "@/lib/playbooks/proposals";
import { computeRunSignals, describeSignals } from "@/lib/playbooks/signals";
import { capText, oneLine, redactText } from "@/lib/playbooks/text";
import { cycleRunsOf } from "@/lib/workflows/cycle";
import { GRADE_CRITERIA } from "@/lib/types";
import type { Playbook, PlaybookRun } from "@/lib/types";
import { COLLECTOR_MAX_CHARS_BY_ID } from "./types";
import type { CollectorContext } from "./types";

export const REVIEW_RUNS_PER_PLAYBOOK = 5;
const TEXT_FIELD_CAP = 3000;
const EXCERPT_CAP = 300;
/** Shortest excerpt worth showing. */
const MIN_EXCERPT = 60;
/** Room for the final redaction in `runCollectors`, should a cut leave something it rewrites to a longer marker. */
const REDACTION_MARGIN = 200;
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

interface ReviewSection {
  name: string;
  /** What the review cannot do without: header, proposals and each ungraded run with its signals. */
  essential: string;
  /** Run details, graded runs, feedback and examples: cut before anything in `essential`. */
  details: string;
  /** Instructions and prompt template, already redacted: they get only the space left. */
  fields: Array<{ label: string; value: string; limit: number }>;
}

/** Shares `available` characters: a small want is met in full and what it leaves goes to the larger ones. */
function shareOut(wants: number[], available: number): number[] {
  const granted = wants.map(() => 0);
  let remaining = Math.max(0, available);
  wants
    .map((want, index) => ({ want, index }))
    .sort((a, b) => a.want - b.want)
    .forEach(({ want, index }, position) => {
      granted[index] = Math.min(want, Math.floor(remaining / (wants.length - position)));
      remaining -= granted[index];
    });
  return granted;
}

const NOT_WHOLE = "do not propose a full replacement of it";

/** One config text in at most `maxChars` (never less than its "omitted" label); the label says when it is not whole. */
function renderField({ label, value, limit }: ReviewSection["fields"][number], maxChars: number): string {
  const whole = `${label}:\n${value}`;
  if (value.length <= limit && whole.length <= maxChars) {
    return whole;
  }
  const shortened = (kept: number) => `${label} (TRUNCATED to ${kept} of ${value.length} characters; ${NOT_WHOLE}):\n`;
  const most = Math.min(limit, value.length - 1);
  const kept = Math.min(most, maxChars - shortened(most).length);
  if (kept >= MIN_EXCERPT) {
    return `${shortened(kept)}${value.slice(0, kept)}`;
  }
  const omitted = `${label} (OMITTED, ${value.length} characters; ${NOT_WHOLE})`;
  return whole.length <= omitted.length ? whole : omitted;
}

/** Characters `capText` adds for its marker, at most. */
const markerLength = (name: string) => `\n…[${name} review data truncated: 9999999 more characters omitted]`.length;

/** `capText` whose result, marker included, fits `maxChars`. */
function fit(text: string, maxChars: number, name: string): string {
  return text.length <= maxChars ? text : capText(text, Math.max(0, maxChars - markerLength(name)), `${name} review data`);
}

/** Fits every section into `budget`: essentials first, then details and config text from what is left. */
function renderSections(sections: ReviewSection[], budget: number): string[] {
  const sized = sections.map((section) => {
    const smallest = section.fields.map((field) => renderField(field, 0));
    const whole = section.fields.map((field) => renderField(field, Number.MAX_SAFE_INTEGER));
    const length = (parts: string[]) => parts.reduce((sum, part) => sum + part.length + 1, 0);
    const detailsFloor = Math.min(section.details.length, markerLength(section.name));
    return {
      smallest,
      whole,
      floor: section.essential.length + length(smallest) + detailsFloor + 1,
      want: section.details.length - detailsFloor + length(whole) - length(smallest)
    };
  });
  const floors = shareOut(sized.map((size) => size.floor), budget);
  const extras = shareOut(
    sized.map((size) => size.want),
    budget - floors.reduce((sum, floor) => sum + floor, 0)
  );

  return sections.map((section, index) => {
    const { smallest, whole, floor } = sized[index];
    const share = floors[index] + extras[index];
    if (floors[index] < floor) {
      const tail = smallest.join("\n");
      return [fit(section.essential, share - tail.length - 1, section.name), tail].filter(Boolean).join("\n");
    }
    const detailsFloor = Math.min(section.details.length, markerLength(section.name));
    const details = fit(section.details, detailsFloor + extras[index], section.name);
    let spare = extras[index] - (details.length - detailsFloor);
    const grants = shareOut(
      whole.map((text, at) => text.length - smallest[at].length),
      spare
    );
    const config = section.fields.map((field, at) => {
      const text = renderField(field, smallest[at].length + grants[at]);
      spare -= text.length - smallest[at].length;
      return text;
    });
    return [section.essential, details, ...config].filter(Boolean).join("\n");
  });
}

function reviewPlaybook(playbook: Playbook): ReviewSection {
  const version = getCurrentPlaybookVersionNumber(playbook.id);
  const essential: string[] = [
    `### ${playbook.name} — id ${playbook.id}, ${playbook.category}, ${playbook.enabled ? "enabled" : "disabled"}, version ${version}`,
    describeConfig(playbook)
  ];
  const details: string[] = [];

  const proposals = listPlaybookProposals({ playbookId: playbook.id });
  const pending = proposals.filter((proposal) => proposal.status === "pending");
  for (const proposal of pending) {
    essential.push(`PENDING proposal ${proposal.id} (${describeChange(proposal.change)}, priority ${proposal.grade.priority}): do NOT propose anything for this playbook until it is decided.`);
  }
  for (const rejected of proposals.filter((proposal) => proposal.status === "rejected").slice(0, 3)) {
    essential.push(`- REJECTED earlier, do not re-propose: ${describeChange(rejected.change)} — reason: ${oneLine(rejected.rejectionReason ?? "none given", 200)}`);
  }
  for (const applied of proposals.filter((proposal) => proposal.status === "approved").slice(0, 2)) {
    const comparison = checkProposalOutcome(applied, (run) => computeRunSignals(run, playbook));
    if (comparison) {
      essential.push(
        `- applied proposal ${applied.id} (${describeChange(applied.change)}, now version ${comparison.appliedVersion}): outcome ${comparison.verdict.toUpperCase()} — ${comparison.reasons.join("; ")}` +
          `${comparison.recommendRestoreVersion ? ` — RECOMMEND restoring version ${comparison.recommendRestoreVersion}` : ""}`
      );
    }
  }

  const runs = listPlaybookRuns(playbook.id).filter((run) => run.status !== "queued" && run.status !== "running" && !run.noModelCall);
  const recent = runs.slice(0, REVIEW_RUNS_PER_PLAYBOOK);
  if (!recent.length) {
    essential.push("No finished runs yet.");
  }
  const ungraded = recent.filter((run) => !run.grade);
  // Ungraded first: their lines are essential and their details are the last details to be cut.
  for (const run of [...ungraded, ...recent.filter((run) => run.grade)]) {
    const signals = computeRunSignals(run, playbook);
    const line = `- run ${run.id} v${run.versionNumber ?? 1} ${run.status} ${run.finishedAt?.slice(0, 16) ?? run.queuedAt.slice(0, 16)}: ${describeSignals(signals)}; ${describeGrade(run)}`;
    const more: string[] = [];
    if (run.error) more.push(`    error: ${oneLine(run.error, 200)}`);
    if (run.report) {
      more.push(`    report (${run.report.health}): ${oneLine(run.report.summary, REPORT_CAP)}`);
      const titles = run.report.findings.slice(0, 6).map((finding) => `[${finding.kind}/${findingLevel(finding)}] ${oneLine(finding.title, 100)}`);
      if (titles.length) more.push(`    findings: ${titles.join("; ")}`);
    }
    const items = listAttentionItems({ projectIds: [run.projectId] }).filter((item) => item.sourceRunId === run.id);
    if (items.length) {
      more.push(`    attention items: ${items.map((item) => `${item.status}: ${oneLine(item.title, 80)}`).join("; ")}`);
    }
    if (run.grade) {
      details.push(line, ...more);
    } else {
      essential.push(line);
      if (more.length) details.push(`- details of run ${run.id}:`, ...more);
    }
  }

  const runIds = new Set(recent.map((run) => run.id));
  const feedback = listFeedback({ subjectType: "playbook_run" }).filter((item) => runIds.has(item.subjectId));
  for (const item of feedback.slice(0, 6)) {
    details.push(`- feedback ${item.id} on run ${item.subjectId} [${item.rating}]${item.comment ? `: ${oneLine(item.comment, 300)}` : ""}`);
  }

  for (const example of listReferenceExamples(playbook.id).slice(0, 3)) {
    const run = getPlaybookRun(example.runId);
    details.push(`- reference example (${example.kind}) run ${example.runId}: ${oneLine(example.note, 200)}${run?.report ? ` — summary: ${oneLine(run.report.summary, 300)}` : ""}`);
  }

  // With nothing to grade, an excerpt of the config text is enough.
  const limit = ungraded.length ? TEXT_FIELD_CAP : EXCERPT_CAP;
  const fields = pending.length
    ? []
    : [
        { label: "instructions", value: redactText(playbook.instructions), limit },
        { label: "prompt template", value: redactText(playbook.promptTemplate), limit }
      ];
  // Redacted here, before any cut, so a cut can never leave part of a secret that no longer matches.
  return { name: playbook.name, essential: redactText(essential.join("\n")), details: redactText(details.join("\n")), fields };
}

/**
 * Everything the Playbook Reviewer needs about its target playbooks (all, a category or a list of ids). The reviewer
 * itself and the orchestrator are targets like any other. Redacted and capped in total; space a short section does not
 * need goes to the longer ones.
 */
export function collectPlaybookReview(context: CollectorContext): string {
  const reviewer = { id: context.playbook.id, projectId: context.project.id, reviewTargets: context.playbook.reviewTargets };
  const targets = reviewTargetsOf(reviewer);
  if (!targets.length) {
    return "No playbook matches this review's target selector.";
  }
  const total = COLLECTOR_MAX_CHARS_BY_ID.playbook_review ?? 24_000;
  const cycle = context.cycle ? cycleRunsOf(context.cycle.runId) : undefined;
  const today = cycle
    ? [`Grade today's runs first: ${[...cycle.runs.values()].map((run) => run.id).join(", ") || "none"}.${cycle.missing.length ? ` Missing today: ${cycle.missing.join("; ")}.` : ""}`]
    : [];
  const intro = redactText([`Reviewing ${targets.length} playbook(s). "UNGRADED" runs need a grade from you.`, ...today].join("\n\n"));
  const budget = total - intro.length - 2 * targets.length - REDACTION_MARGIN;
  return [intro, ...renderSections(targets.map(reviewPlaybook), budget)].join("\n\n");
}
