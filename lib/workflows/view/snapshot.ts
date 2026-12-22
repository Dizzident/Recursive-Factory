/** What the live view shows of a project: each workflow with the runs that are on its graph or finished today. */
import { getWorkflowChangeCounter } from "@/lib/mock-db";
import { listDefinitions, listRuns } from "@/lib/workflows/store";
import type { StepDefinition } from "@/lib/workflows/types";
import type { RunView } from "@/lib/workflows/view/model";

export interface WorkflowSnapshot {
  version: number;
  workflows: Array<{ templateKey: string; name: string; steps: StepDefinition[]; runs: RunView[] }>;
}

/** Only what the graph draws: no thread, no step data beyond the hand-back reasons. */
export function runView(run: RunView): RunView {
  return {
    id: run.id,
    title: run.title,
    status: run.status,
    steps: run.steps,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt,
    states: Object.fromEntries(
      Object.entries(run.states).map(([id, state]) => [
        id,
        { status: state.status, outcome: state.outcome, attempts: state.attempts, rounds: state.rounds, detail: state.detail, awaitingPerson: state.awaitingPerson, skip: state.skip, finishedAt: state.finishedAt, data: state.data?.handBack ? { handBack: state.data.handBack } : undefined }
      ])
    )
  };
}

export function workflowSnapshot(projectId: string, now: Date = new Date()): WorkflowSnapshot {
  const version = getWorkflowChangeCounter(projectId);
  const today = now.toISOString().slice(0, 10);
  const runs = listRuns(projectId).filter((run) => run.status === "running" || run.status === "waiting" || (run.finishedAt ?? "").startsWith(today));
  return {
    version,
    workflows: listDefinitions(projectId).map((definition) => ({
      templateKey: definition.templateKey,
      name: definition.name,
      steps: definition.steps,
      runs: runs.filter((run) => run.templateKey === definition.templateKey).slice(0, 100).map(runView)
    }))
  };
}
