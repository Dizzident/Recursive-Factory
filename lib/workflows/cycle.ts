/** What a workflow run's playbook steps produced, for the collectors that look at "the other runs". */
import { getPlaybookRun } from "@/lib/mock-db";
import { getRun } from "@/lib/workflows/store";
import type { PlaybookRun } from "@/lib/types";

export interface CycleRuns {
  /** Playbook id to the run this cycle started. */
  runs: Map<string, PlaybookRun>;
  /** "<step name>: why" for every input that produced no completed report. */
  missing: string[];
}

export function cycleRunsOf(workflowRunId: string): CycleRuns | undefined {
  const workflowRun = getRun(workflowRunId);
  if (!workflowRun) return undefined;
  const runs = new Map<string, PlaybookRun>();
  const missing: string[] = [];
  for (const step of workflowRun.steps) {
    if (step.kind !== "playbook" && !step.slot) continue;
    const state = workflowRun.states[step.id];
    const run = state.ref?.playbookRunId ? getPlaybookRun(state.ref.playbookRunId) : undefined;
    if (run) runs.set(run.playbookId, run);
    if (state.status === "skipped" || (state.status === "done" && state.outcome === "failed")) {
      missing.push(`${step.name}: ${state.detail ?? state.status}`);
    }
  }
  return { runs, missing };
}
