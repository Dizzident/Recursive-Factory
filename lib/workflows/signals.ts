/**
 * "Something a workflow may be waiting for happened." Dependency-free so the data and playbook layers can emit without
 * import cycles; nothing happens until startup subscribes the workflow controller, and the periodic scan covers losses.
 */
export type WorkflowSignal = { projectId: string } & (
  | { kind: "playbook_run_finished"; runId: string }
  | { kind: "finding"; runId: string; severity: string; findingKind: string; title: string }
  | { kind: "session_changed"; sessionId: string }
  | { kind: "integration_ready"; head?: string }
  | { kind: "feedback"; feedbackId: string }
  | { kind: "workflow_finished"; workflowRunId: string; templateKey: string; status: string }
);

type Listener = (signal: WorkflowSignal) => void;

const globalSignals = globalThis as typeof globalThis & { __rfWorkflowListeners?: Set<Listener> };
const listeners = (globalSignals.__rfWorkflowListeners ??= new Set<Listener>());

export function emitWorkflowSignal(signal: WorkflowSignal): void {
  for (const listener of listeners) {
    try {
      listener(signal);
    } catch {
      // A listener must never break the write that announced the change.
    }
  }
}

export function onWorkflowSignal(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetWorkflowListenersForTests(): void {
  listeners.clear();
}
