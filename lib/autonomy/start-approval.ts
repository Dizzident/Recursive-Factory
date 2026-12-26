import { createHash } from "node:crypto";

import { detectHardStops } from "@/lib/autonomy/policy";
import { loadStoredPolicy } from "@/lib/autonomy/policy-store";
import { improvementTaskProjectId } from "@/lib/mock-db";
import type { ActorKind, ImprovementTask } from "@/lib/types";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Identifies what a task asks for: all of it that a plan is made from, its priority, and why it or its plan asks. */
function taskText(task: ImprovementTask): string {
  return hash([
    task.type,
    task.priority ?? null,
    task.description,
    task.proposedChange,
    task.reflectionText,
    task.ownerNotes ?? [],
    Boolean(task.designFirst),
    task.design ?? null,
    task.askBeforeStart ?? null,
    task.askPlanApproval ?? null
  ]);
}

/** Stored with a question about starting tasks: what each asked for when the question was raised. */
export function textsOf(tasks: readonly ImprovementTask[]): Record<string, string> {
  return Object.fromEntries(tasks.map((task) => [task.id, taskText(task)]));
}

/** Identifies the project's stored policy. Every save gives another value, also one that restores an earlier policy. */
export function policyVersion(projectId: string): string {
  const { preset, overrides, updatedAt } = loadStoredPolicy(projectId);
  return hash([preset, overrides, updatedAt]);
}

/** The answer to a question about starting tasks: the texts it was asked about, and who gave it under which policy. */
export interface StartAnswer {
  texts?: Record<string, string>;
  by?: ActorKind;
  policy?: string;
}

/** Whether the task asks for something else than when the question was raised. Older questions do not say. */
export function changedSinceAsked(task: ImprovementTask, answer: StartAnswer): boolean {
  const asked = answer.texts?.[task.id];
  return asked !== undefined && asked !== taskText(task);
}

/** What an answer leaves with a task it approved, until a plan is started on it. */
export function approvalOf(task: ImprovementTask, answer: StartAnswer): ImprovementTask["startApproval"] {
  const text = answer.texts?.[task.id];
  return text ? { text, by: answer.by, policy: answer.policy, unused: true } : undefined;
}

/**
 * The approval that started a split plan covers each of its tasks once more. The split may add the plan's own question
 * and the owners' concerns to the task (`after`); any other change since the question ends the approval.
 */
export function approvalOfPart(before: ImprovementTask, after: ImprovementTask = before): ImprovementTask["startApproval"] {
  const approval = before.startApproval;
  return approval?.text === taskText(before) ? { ...approval, text: taskText(after), unused: true } : undefined;
}

/** Whether what the planner would read of the task names a hard stop. */
function namesHardStop(task: ImprovementTask): boolean {
  const read = [task.description, task.proposedChange, task.reflectionText, ...(task.ownerNotes ?? []), ...(task.askPlanApproval?.concerns ?? []), task.design?.title ?? ""];
  return Boolean(task.askBeforeStart?.categories.length) || detectHardStops(read.join("\n")).length > 0;
}

/**
 * Whether an approved question about starting this task still covers it: a person approved it, the approval has not been
 * used, neither the task nor the project's policy has changed since, and the task names no hard stop.
 */
export function startIsApproved(task: ImprovementTask): boolean {
  const approval = task.startApproval;
  const projectId = improvementTaskProjectId(task);
  return (
    approval?.unused === true &&
    approval.by === "person" &&
    projectId !== undefined &&
    approval.policy === policyVersion(projectId) &&
    approval.text === taskText(task) &&
    !namesHardStop(task)
  );
}
