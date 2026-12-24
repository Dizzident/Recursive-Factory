import { listOpenImprovementTasksForProject } from "@/lib/mock-db";
import { capText, oneLine } from "@/lib/playbooks/text";
import { stripUntrusted } from "@/lib/untrusted-text";
import type { ImprovementTask } from "@/lib/types";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

/** Open improvement tasks (queued, testing, approved), oldest first, with their age in days. */
export function collectImprovementQueue(context: CollectorContext, holdBack: (task: ImprovementTask) => boolean = () => false): string {
  const tasks = listOpenImprovementTasksForProject(context.project.id);
  if (!tasks.length) {
    return "The improvement queue is empty.";
  }
  const rows = tasks.slice(0, 30).map((task) => {
    const ageDays = Math.max(0, Math.floor((context.now.getTime() - Date.parse(task.createdAt)) / 86_400_000));
    if (holdBack(task)) return `- ${task.id} [${task.status}] (text held back)`;
    return `- ${task.id} [${task.status}] ${task.type === "scaffolding_update" ? "scaffolding" : "code"}, ${ageDays}d old: ${oneLine(task.description, 160)} — proposed: ${oneLine(stripUntrusted(task.proposedChange), 300)}`;
  });
  if (tasks.length > 30) {
    rows.push(`…and ${tasks.length - 30} more open tasks omitted.`);
  }
  return capText([`${tasks.length} open tasks, oldest first:`, ...rows].join("\n"), COLLECTOR_MAX_CHARS, "task list");
}
