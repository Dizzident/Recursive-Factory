/**
 * The status part of IMPLEMENTATION_PLAN.md, which the app writes at each merge from its task records (decision 0060), in
 * place of agents ticking boxes. Only a plan that has the app's markers gets it; the rest of the plan stays as agents
 * wrote it, and a change between the markers is refused at integration (`appWrittenChanges`).
 */

import { improvementTaskProjectId, listImprovementTasks } from "@/lib/mock-db";
import { PLAN_ARCHIVE_DIR, STATUS_END, STATUS_START, statusBlock } from "@/lib/records/app-written";
import { inlineText } from "@/lib/records/indexes";
import type { ImprovementTask } from "@/lib/types";

export const MAX_LISTED_TASKS = 60;
const OPEN: ReadonlyArray<ImprovementTask["status"]> = ["queued", "testing", "approved"];
const ORDER: ReadonlyArray<ImprovementTask["status"]> = ["queued", "testing", "approved", "deployed", "rejected"];
const WORDS: Record<ImprovementTask["status"], string> = { queued: "queued", testing: "being tested", approved: "approved", deployed: "deployed", rejected: "rejected" };

/** The block, markers included, for these tasks: the same tasks always give the same text. */
export function renderStatus(tasks: readonly ImprovementTask[]): string {
  const count = (status: ImprovementTask["status"]) => tasks.filter((task) => task.status === status).length;
  const open = tasks
    .filter((task) => OPEN.includes(task.status))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || OPEN.indexOf(a.status) - OPEN.indexOf(b.status) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const line = (task: ImprovementTask) => {
    const facts = [WORDS[task.status], task.priority === undefined ? undefined : `priority ${task.priority}`, task.dispatchState].filter(Boolean).join(", ");
    const title = (task.description ?? "").split("\n").find((text) => text.trim()) ?? "(no description)";
    return `- ${inlineText(task.id)} (${facts}): ${inlineText(title)}`;
  };
  return [
    STATUS_START,
    "## Status",
    "",
    `Written by the app from its task records at each merge (decision 0060); a change to this part is refused. Sections whose every item was done are kept, unchanged, in \`${PLAN_ARCHIVE_DIR}/\`.`,
    "",
    `Tasks: ${ORDER.map((status) => `${count(status)} ${WORDS[status]}`).join(", ")}.`,
    "",
    open.length ? "Open tasks, highest priority first:" : "No open tasks.",
    ...open.slice(0, MAX_LISTED_TASKS).map(line),
    ...(open.length > MAX_LISTED_TASKS ? [`- and ${open.length - MAX_LISTED_TASKS} more open tasks, in the app's task list`] : []),
    STATUS_END
  ].join("\n");
}

/** The plan with its status part written again, or undefined when it has no single pair of the app's markers. */
export function withStatus(plan: string, block: string): string | undefined {
  const current = statusBlock(plan);
  if (current === null || current === "malformed") return undefined;
  const start = plan.indexOf(STATUS_START);
  return `${plan.slice(0, start)}${block}${plan.slice(start + current.length)}`;
}

/** The project's tasks, for its plan. */
export function projectTasks(projectId: string): ImprovementTask[] {
  return listImprovementTasks("all").filter((task) => improvementTaskProjectId(task) === projectId);
}
