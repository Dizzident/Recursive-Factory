import { failedTooOften } from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { improvementTaskProjectId, listAttentionItems, listImprovementTasks } from "@/lib/mock-db";

/**
 * For the operator before a rollback (`holdTasksForRollback`, lib/dispatch/pause.ts): what an answer can start on an
 * earlier version although the task is held. Ids only.
 */
export interface RollbackQuestions {
  /** Queued tasks at the failure limit with no question yet: an earlier version asks about them whatever hold they carry. */
  atFailureLimit: string[];
  /** Open questions whose approval starts queued tasks. */
  open: string[];
}

export function rollbackQuestions(projectId: string): RollbackQuestions {
  const max = loadPolicy(projectId).rules.escalation.maxFailures;
  const queued = listImprovementTasks("queued").filter((task) => improvementTaskProjectId(task) === projectId);
  return {
    // "planning" marks are cleared after a restart; "blocked" has its question and "declined" is not started.
    atFailureLimit: queued.filter((task) => (!task.dispatchState || task.dispatchState === "planning") && failedTooOften(task, max)).map((task) => task.id),
    open: listAttentionItems({ projectIds: [projectId] })
      .filter((item) => item.status === "open" && item.decision?.action.type === "dispatch_tasks")
      .map((item) => item.id)
  };
}
