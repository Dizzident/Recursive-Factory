import { listClaudeUsage, listImprovementTasks, listPlaybookRunsForProject, listPlaybooks, listAllSessions } from "@/lib/mock-db";
import { capText } from "@/lib/playbooks/text";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";
import type { ClaudeUsageRecord, ImprovementTask } from "@/lib/types";

const usd = (value: number) => `$${value.toFixed(4)}`;

const UNRECORDED_MODEL = "model not recorded";

/**
 * What reflection cost in the window against what became of the tasks it filed in the same window, in total and per
 * model. A recent task has had little time to be deployed, so read short windows with care.
 */
function reflectionValue(projectId: string, since: string, usage: ClaudeUsageRecord[]): string[] {
  const sessions = new Map(listAllSessions().map((session) => [session.id, session]));
  // Only a reflection files a task from a session, apart from design slices; playbook and CI tasks name no session.
  const tasks = listImprovementTasks("all")
    .filter((task) => task.createdAt >= since)
    .filter((task) => sessions.has(task.sourceSessionId))
    .filter((task) => !task.design)
    .filter((task) => sessions.get(task.sourceSessionId)!.projectId === projectId);
  const rows = new Map<string, { runs: number; spend: number; failed: number; tasks: ImprovementTask[] }>();
  const row = (model: string | undefined) => {
    const name = model ?? UNRECORDED_MODEL;
    const entry = rows.get(name) ?? { runs: 0, spend: 0, failed: 0, tasks: [] };
    rows.set(name, entry);
    return entry;
  };
  for (const record of usage) {
    const entry = row(record.model);
    entry.runs += 1;
    entry.spend += record.costUsd;
  }
  for (const session of [...sessions.values()].filter((candidate) => candidate.projectId === projectId)) {
    for (const run of session.reflectionRuns ?? []) {
      if (run.failed && run.startedAt >= since) row(run.model).failed += 1;
    }
  }
  // Only the last run of a session can have filed tasks: a retry follows a failure, which files none.
  for (const task of tasks) row(sessions.get(task.sourceSessionId)!.reflectionRuns?.at(-1)?.model).tasks.push(task);

  const outcomes = (filed: ImprovementTask[]) => {
    const deployed = filed.filter((task) => task.status === "deployed").length;
    const rejected = filed.filter((task) => task.status === "rejected");
    const merged = rejected.filter((task) => task.mergedIntoTaskId).length;
    const fixed = rejected.filter((task) => task.closedAsFixedByTaskId).length;
    return { deployed, rejected: rejected.length - merged - fixed, merged, fixed, open: filed.length - deployed - rejected.length };
  };
  const filedText = (filed: ImprovementTask[]) => {
    const n = outcomes(filed);
    return `tasks filed: ${filed.length} (deployed ${n.deployed}, rejected ${n.rejected}, merged as duplicates ${n.merged}, closed as already fixed ${n.fixed}, open ${n.open})`;
  };
  const perDeployed = (spend: number, filed: ImprovementTask[]) => {
    const { deployed } = outcomes(filed);
    return deployed ? usd(spend / deployed) : "n/a (none deployed)";
  };
  const rate = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "n/a");
  const spend = usage.reduce((total, record) => total + record.costUsd, 0);
  const models = [...rows.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const notes = models.flatMap(([model, entry]) => {
    if (model === UNRECORDED_MODEL) {
      return [`  - Note: no model was stored for the older runs under "${UNRECORDED_MODEL}", so which model ran is unknown and that row must not be compared with a named model.`];
    }
    const { open } = outcomes(entry.tasks);
    return open ? [`  - Note: the rates of ${model} are not settled: ${open} of its tasks ${open === 1 ? "is" : "are"} still open. Compare them again once those are decided.`] : [];
  });

  return [
    "Reflection cost against value:",
    `  - runs: ${usage.length}, spend: ${usd(spend)}`,
    `  - ${filedText(tasks)}`,
    `  - spend per deployed task: ${perDeployed(spend, tasks)}`,
    ...models.map(([model, entry]) => {
      const n = outcomes(entry.tasks);
      return `  - ${model}: runs ${entry.runs}, spend ${usd(entry.spend)}, failed runs ${entry.failed}, ${filedText(entry.tasks)}, deployed rate ${rate(n.deployed, entry.tasks.length)}, rejected rate ${rate(n.rejected, entry.tasks.length)}, spend per run ${entry.runs ? usd(entry.spend / entry.runs) : "n/a"}, spend per deployed task ${perDeployed(entry.spend, entry.tasks)}`;
    }),
    ...notes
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
    ...reflectionValue(context.project.id, since, usage.filter((record) => record.source === "reflection")),
    "By playbook:",
    ...(perPlaybook.size
      ? [...perPlaybook.entries()]
          .sort((a, b) => b[1].cost - a[1].cost)
          .map(([id, entry]) => `  - ${names.get(id) ?? id}: ${usd(entry.cost)} over ${entry.runs} runs${entry.budgetStops ? `, ${entry.budgetStops} stopped by budget` : ""}`)
      : ["  - none"])
  ];
  return capText(lines.join("\n"), COLLECTOR_MAX_CHARS, "cost summary");
}
