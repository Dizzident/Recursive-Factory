import { improvementTaskProjectId, listClaudeUsage, listImprovementTasks, listPlaybookRunsForProject, listPlaybooks } from "@/lib/mock-db";
import { capText } from "@/lib/playbooks/text";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

const usd = (value: number) => `$${value.toFixed(4)}`;

/**
 * What reflection cost in the window against what became of the tasks it filed in the same window. A recent task has had
 * little time to be deployed, so read short windows with care.
 */
function reflectionValue(projectId: string, since: string, runs: number, spend: number): string[] {
  const tasks = listImprovementTasks("all").filter(
    (task) => task.createdAt >= since && !task.sourceSessionId.startsWith("playbook-run:") && improvementTaskProjectId(task) === projectId
  );
  const deployed = tasks.filter((task) => task.status === "deployed").length;
  const rejected = tasks.filter((task) => task.status === "rejected");
  const merged = rejected.filter((task) => task.mergedIntoTaskId).length;
  const fixed = rejected.filter((task) => task.closedAsFixedByTaskId).length;
  return [
    "Reflection cost against value:",
    `  - runs: ${runs}, spend: ${usd(spend)}`,
    `  - tasks filed: ${tasks.length} (deployed ${deployed}, rejected ${rejected.length - merged - fixed}, merged as duplicates ${merged}, closed as already fixed ${fixed}, open ${tasks.length - deployed - rejected.length})`,
    `  - spend per deployed task: ${deployed ? usd(spend / deployed) : "n/a (none deployed)"}`
  ];
}

/**
 * Claude spend over the window, from the cost ledger (playbook runs, execution sessions, plans, investigations,
 * reflections), with totals per day and per source. Spend before the ledger existed is unknown, not zero.
 */
export function collectCosts(context: CollectorContext): string {
  const since = new Date(context.now.getTime() - context.playbook.windowHours * 3_600_000).toISOString();
  const usage = listClaudeUsage(context.project.id, since);
  if (!usage.length) {
    return `No Claude spend recorded in the last ${context.playbook.windowHours} hours (spend before cost recording was added is unknown).`;
  }

  const byDay = new Map<string, number>();
  const bySource = new Map<string, number>();
  let total = 0;
  for (const record of usage) {
    const day = record.createdAt.slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + record.costUsd);
    bySource.set(record.source, (bySource.get(record.source) ?? 0) + record.costUsd);
    total += record.costUsd;
  }

  const names = new Map(listPlaybooks({ projectIds: [context.project.id] }).map((playbook) => [playbook.id, playbook.name]));
  const perPlaybook = new Map<string, { cost: number; runs: number; budgetStops: number }>();
  for (const run of listPlaybookRunsForProject(context.project.id, since)) {
    const entry = perPlaybook.get(run.playbookId) ?? { cost: 0, runs: 0, budgetStops: 0 };
    entry.cost += run.costUsd ?? 0;
    entry.runs += 1;
    entry.budgetStops += run.status === "stopped_budget" ? 1 : 0;
    perPlaybook.set(run.playbookId, entry);
  }

  const lines = [
    `Total Claude spend in the last ${context.playbook.windowHours}h: ${usd(total)} across ${usage.length} entries`,
    "By source:",
    ...[...bySource.entries()].sort((a, b) => b[1] - a[1]).map(([source, cost]) => `  - ${source}: ${usd(cost)}`),
    "By day (UTC):",
    ...[...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, cost]) => `  - ${day}: ${usd(cost)}`),
    "By playbook:",
    ...(perPlaybook.size
      ? [...perPlaybook.entries()]
          .sort((a, b) => b[1].cost - a[1].cost)
          .map(([id, entry]) => `  - ${names.get(id) ?? id}: ${usd(entry.cost)} over ${entry.runs} runs${entry.budgetStops ? `, ${entry.budgetStops} stopped by budget` : ""}`)
      : ["  - none"]),
    ...reflectionValue(context.project.id, since, usage.filter((record) => record.source === "reflection").length, bySource.get("reflection") ?? 0)
  ];
  return capText(lines.join("\n"), COLLECTOR_MAX_CHARS, "cost summary");
}
