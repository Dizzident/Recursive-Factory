import { getLatestPlaybookRun, listAttentionItems, listPlaybooks } from "@/lib/mock-db";
import { capText, oneLine } from "@/lib/playbooks/text";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

/** Latest run of every other playbook of the project, plus unacknowledged attention items. */
export function collectPlaybookRuns(context: CollectorContext): string {
  const others = listPlaybooks({ projectIds: [context.project.id] }).filter((playbook) => playbook.id !== context.playbook.id);
  const lines: string[] = [];

  if (!others.length) {
    lines.push("There are no other playbooks in this project.");
  }
  for (const playbook of others) {
    const run = getLatestPlaybookRun(playbook.id);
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
      lines.push(`    * [${finding.severity}/${finding.kind}] ${oneLine(finding.title, 150)}`);
    }
  }

  const open = listAttentionItems({ projectIds: [context.project.id], status: "open" });
  lines.push(`Open attention items nobody has acknowledged: ${open.length}`);
  for (const item of open.slice(0, 15)) {
    const ageHours = Math.floor((context.now.getTime() - Date.parse(item.createdAt)) / 3_600_000);
    lines.push(`  - [${item.severity}] ${oneLine(item.title, 150)} (${ageHours}h old)`);
  }
  return capText(lines.join("\n"), COLLECTOR_MAX_CHARS, "playbook summary");
}
