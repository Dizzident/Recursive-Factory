import type { ImprovementTask } from "@/lib/types";

/**
 * What a person may do with a task in the pipeline, from the task's stored state. The page shows buttons from this and
 * the server refuses from this (`applyPipelineDecision`, lib/mock-db.ts), so the two cannot differ. Playbook updates are
 * decided through their proposal and are not covered here.
 */
export interface TaskActions {
  /** Approve Manual Deployment and Reject. */
  decide: boolean;
  requeue: boolean;
}

/** `dispatchSessionExists`: whether the record of `task.dispatchSessionId` is still stored. */
export function allowedTaskActions(task: ImprovementTask, dispatchSessionExists: boolean): TaskActions {
  if (task.type === "playbook_update" || task.autoVerified) {
    return { decide: false, requeue: false };
  }
  const decide =
    (task.status === "queued" && task.dispatchState !== "planning") ||
    (task.status === "approved" && !task.dispatchSessionId) ||
    // No session page could close a testing task whose session record is gone.
    (task.status === "testing" && (!task.dispatchSessionId || !dispatchSessionExists));
  return { decide, requeue: task.status === "rejected" && Boolean(task.mergedIntoTaskId || task.closedAsFixedByTaskId) };
}
