/** What the live view shows of a project: each workflow with the runs that are on its graph or finished today. */
import { getWorkflowChangeCounter } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import { listDefinitions, listRuns } from "@/lib/workflows/store";
import type { StepDefinition } from "@/lib/workflows/types";
import type { RunView } from "@/lib/workflows/view/model";

export interface WorkflowSnapshot {
  version: number;
  workflows: Array<{ templateKey: string; name: string; steps: StepDefinition[]; runs: RunView[] }>;
}

const clean = (text: string | undefined) => (text === undefined ? undefined : redactText(text));

/** The steps as the graph needs them: no handler parameters, and names redacted like any other free text. */
function stepViews(steps: StepDefinition[]): StepDefinition[] {
  return steps.map((step) => ({ ...step, name: redactText(step.name), role: redactText(step.role), slot: clean(step.slot), params: undefined }));
}

/** Only what the graph draws: no thread, no step data beyond the hand-back reasons. Redacted again on the way out. */
export function runView(run: RunView): RunView {
  return {
    id: run.id,
    title: redactText(run.title),
    status: run.status,
    steps: stepViews(run.steps),
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt,
    states: Object.fromEntries(
      Object.entries(run.states).map(([id, state]) => [
        id,
        { status: state.status, outcome: state.outcome, attempts: state.attempts, rounds: state.rounds, detail: clean(state.detail), awaitingPerson: state.awaitingPerson, skip: state.skip, finishedAt: state.finishedAt, data: state.data?.handBack ? { handBack: (state.data.handBack as string[]).map(redactText) } : undefined }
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
      steps: stepViews(definition.steps),
      runs: runs.filter((run) => run.templateKey === definition.templateKey).slice(0, 100).map(runView)
    }))
  };
}
