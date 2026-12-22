/** Connects signals to runs: advances the runs that wait for something and starts the ones an event triggers. */
import { onDispatchEvent } from "@/lib/dispatch/events";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { advanceRun } from "@/lib/workflows/engine";
import { onWorkflowSignal } from "@/lib/workflows/signals";
import type { WorkflowSignal } from "@/lib/workflows/signals";
import { listRuns } from "@/lib/workflows/store";
import { triggerFromDispatchEvent, triggerFromSignal } from "@/lib/workflows/triggers";
import { ACTIVE_RUN } from "@/lib/workflows/types";
import type { WorkflowRun } from "@/lib/workflows/types";
import type { WorkflowDeps } from "@/lib/workflows/deps";

const logger = getLogger("workflows.controller");

function waitsFor(run: WorkflowRun, signal: WorkflowSignal): boolean {
  const states = Object.values(run.states);
  if (signal.kind === "playbook_run_finished") return states.some((state) => state.status === "running" && state.ref?.playbookRunId === signal.runId);
  if (signal.kind === "session_changed") return run.subject.sessionId === signal.sessionId;
  return false;
}

/** Advances every active run (of one project): the fallback for lost signals and the resume after a restart. */
export async function tickWorkflows(deps: WorkflowDeps = {}, projectId?: string): Promise<number> {
  const active = listRuns(projectId).filter((run) => ACTIVE_RUN.includes(run.status));
  for (const run of active) {
    await advanceRun(run.id, { deps }).catch((error) => logger.error("workflow tick failed", { projectId: run.projectId, runId: run.id, error: serializeError(error) }));
  }
  return active.length;
}

const globalController = globalThis as typeof globalThis & { __rfWorkflowController?: () => void };

export function startWorkflowController(deps: WorkflowDeps = {}): () => void {
  if (globalController.__rfWorkflowController) return globalController.__rfWorkflowController;
  const advance = (runId: string) =>
    void advanceRun(runId, { deps }).catch((error) => logger.error("workflow advance failed", { runId, error: serializeError(error) }));
  const offSignals = onWorkflowSignal((signal) => {
    // Deferred: the signal is emitted in the middle of the write it announces.
    setImmediate(() => {
      try {
        listRuns(signal.projectId).filter((run) => ACTIVE_RUN.includes(run.status) && waitsFor(run, signal)).forEach((run) => advance(run.id));
        triggerFromSignal(signal, deps);
      } catch (error) {
        logger.error("workflow signal failed", { projectId: signal.projectId, kind: signal.kind, error: serializeError(error) });
      }
    });
  });
  const offEvents = onDispatchEvent((event) => {
    setImmediate(() => {
      try {
        if (event.projectId === "*") return;
        triggerFromDispatchEvent(event, deps);
        if (event.kind === "integrated" || event.kind === "decision_answered" || event.kind === "tasks_queued") void tickWorkflows(deps, event.projectId);
      } catch (error) {
        logger.error("workflow event failed", { projectId: event.projectId, kind: event.kind, error: serializeError(error) });
      }
    });
  });
  const stop = () => {
    offSignals();
    offEvents();
    globalController.__rfWorkflowController = undefined;
  };
  globalController.__rfWorkflowController = stop;
  return stop;
}
