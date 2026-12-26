import { getLatestPlaybookRun, getPlaybook, listAttentionItems, listPlaybookProposals, listPlaybooks } from "@/lib/mock-db";
import { findingLevel } from "@/lib/playbooks/filing-cap";
import { describeChange } from "@/lib/playbooks/proposals";
import { capText, oneLine } from "@/lib/playbooks/text";
import { cycleRunsOf } from "@/lib/workflows/cycle";
import { prioritiseData, ownersReviewRuns } from "@/lib/workflows/owners-review/data";
import { ACTIVE_RUN } from "@/lib/workflows/types";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

/** Latest run of every other playbook of the project, plus unacknowledged attention items. */
export function collectPlaybookRuns(context: CollectorContext): string {
  const others = listPlaybooks({ projectIds: [context.project.id] }).filter((playbook) => playbook.id !== context.playbook.id);
  const lines: string[] = [];

  const cycle = context.cycle ? cycleRunsOf(context.cycle.runId) : undefined;
  if (cycle) {
    lines.push("Only the runs of today's cycle are listed. Say in your report which inputs are missing and why.");
    for (const missing of cycle.missing) lines.push(`- MISSING ${missing}`);
  }
  if (!others.length) {
    lines.push("There are no other playbooks in this project.");
  }
  for (const playbook of others) {
    const run = cycle ? cycle.runs.get(playbook.id) : getLatestPlaybookRun(playbook.id);
    if (!run && cycle) continue;
    if (!run) {
      lines.push(`- ${playbook.name} (${playbook.category}, ${playbook.enabled ? "enabled" : "disabled"}): never run`);
      continue;
    }
    lines.push(
      `- ${playbook.name} (${playbook.category}, ${playbook.enabled ? "enabled" : "disabled"}): ${run.status} at ${run.finishedAt ?? run.startedAt ?? run.queuedAt}` +
        `${typeof run.costUsd === "number" ? `, $${run.costUsd.toFixed(4)}` : ""}` +
        `${run.report ? `, health ${run.report.health}: ${oneLine(run.report.summary, 300)}` : ""}` +
        `${run.error ? `, error: ${oneLine(run.error, 200)}` : ""}`
    );
    for (const finding of run.report?.findings.filter((candidate) => candidate.kind !== "info").slice(0, 4) ?? []) {
      lines.push(`    * [${findingLevel(finding)}/${finding.kind}] ${oneLine(finding.title, 150)}`);
    }
  }

  // The owners' review runs before the cycle and is not one of its runs. Ids and counts only, never chat text.
  const review = ownersReviewRuns(context.project.id)[0];
  if (review) {
    const outcome = prioritiseData(review).outcome;
    lines.push(
      `Latest owners' review (${review.createdAt.slice(0, 10)}): ${ACTIVE_RUN.includes(review.status) ? "still running" : review.status}; ` +
        `tasks created: ${outcome?.created.join(", ") || "none"}; priority changes: ${outcome?.changed.length ?? 0}.`
    );
  }

  const pending = listPlaybookProposals({ projectId: context.project.id, status: "pending" });
  lines.push(`Pending playbook-update proposals awaiting a human decision (Improvement Pipeline): ${pending.length}`);
  for (const proposal of pending.slice(0, 8)) {
    const name = getPlaybook(proposal.playbookId)?.name ?? proposal.playbookId;
    lines.push(`  - ${proposal.taskId}: ${oneLine(name, 60)} — ${describeChange(proposal.change)}, priority ${proposal.grade.priority}/100: ${oneLine(proposal.rationale, 200)}`);
  }

  const open = listAttentionItems({ projectIds: [context.project.id], status: "open" });
  lines.push(`Open attention items nobody has acknowledged: ${open.length}`);
  for (const item of open.slice(0, 15)) {
    const ageHours = Math.floor((context.now.getTime() - Date.parse(item.createdAt)) / 3_600_000);
    lines.push(`  - [${item.severity}] ${oneLine(item.title, 150)} (${ageHours}h old)`);
  }
  return capText(lines.join("\n"), COLLECTOR_MAX_CHARS, "playbook summary");
}
