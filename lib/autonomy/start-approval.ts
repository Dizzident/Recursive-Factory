import { createHash } from "node:crypto";

import { detectHardStops } from "@/lib/autonomy/policy";
import type { ImprovementTask } from "@/lib/types";

/** Identifies what a task asks for: every text of it that a plan is made from, and why it always asks. */
function taskText(task: ImprovementTask): string {
  const parts = [task.type, task.description, task.proposedChange, task.reflectionText, task.ownerNotes ?? [], Boolean(task.designFirst), task.askBeforeStart ?? null];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Stored with a question about starting tasks: what each asked for when the question was raised. */
export function textsOf(tasks: readonly ImprovementTask[]): Record<string, string> {
  return Object.fromEntries(tasks.map((task) => [task.id, taskText(task)]));
}

/**
 * Whether an approved question about starting this task still covers it: the approval has not been used, the task asks
 * for what it asked for when the question was raised, and it names no hard stop.
 */
export function startIsApproved(task: ImprovementTask): boolean {
  const approval = task.startApproval;
  return (
    approval?.unused === true &&
    approval.text === taskText(task) &&
    !task.askBeforeStart?.categories.length &&
    !detectHardStops(`${task.description}\n${task.proposedChange}`).length
  );
}
