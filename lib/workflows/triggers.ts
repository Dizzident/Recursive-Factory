/** Starts runs from cron, dispatch events, findings, completed workflows and by hand; one run per occurrence. */
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getFeedback, getPlaybookRun } from "@/lib/mock-db";
import { oneLine, redactText } from "@/lib/playbooks/text";
import type { DispatchEvent } from "@/lib/dispatch/events";
import { advanceRun, startRun } from "@/lib/workflows/engine";
import { isWorkflowActive } from "@/lib/workflows/schedule";
import type { WorkflowSignal } from "@/lib/workflows/signals";
import { getRun, listRuns, listStoredDefinitions } from "@/lib/workflows/store";
import { OWNERS_REVIEW } from "@/lib/workflows/templates";
import { ACTIVE_RUN } from "@/lib/workflows/types";
import type { TriggerDefinition, WorkflowDefinition, WorkflowRun } from "@/lib/workflows/types";
import type { WorkflowDeps } from "@/lib/workflows/deps";

const logger = getLogger("workflows.triggers");

/**
 * Creates the run of one occurrence and moves it in the background. A workflow with a run still going does not start
 * another from the same kind of automatic trigger (a burst of findings is one incident).
 */
export function startFromTrigger(
  definition: WorkflowDefinition,
  kind: TriggerDefinition["kind"],
  key: string,
  subject: WorkflowRun["subject"] = {},
  deps: WorkflowDeps = {}
): WorkflowRun | undefined {
  // The owners' review spends on real calls: it never starts while switched off, by hand either, and never twice at once.
  if (definition.templateKey === OWNERS_REVIEW && (!definition.enabled || listRuns(definition.projectId).some((run) => run.workflowId === definition.id && ACTIVE_RUN.includes(run.status)))) {
    return undefined;
  }
  if (kind !== "manual") {
    // Once a UTC day by itself, whatever its triggers are and however the earlier run ended.
    const today = new Date().toISOString().slice(0, 10);
    if (definition.templateKey === OWNERS_REVIEW && listRuns(definition.projectId).some((run) => run.workflowId === definition.id && run.trigger.kind !== "manual" && run.createdAt.startsWith(today))) return undefined;
    if (!isWorkflowActive(definition)) return undefined;
    if (kind !== "cron" && listRuns(definition.projectId).some((run) => run.workflowId === definition.id && ACTIVE_RUN.includes(run.status))) return undefined;
  }
  const title = subject.text ? `${definition.name}: ${oneLine(subject.text, 80)}` : `${definition.name} ${new Date().toISOString().slice(0, 10)}`;
  const { run, created } = startRun({ definition, trigger: { kind, key }, title, subject: { ...subject, text: subject.text ? redactText(subject.text).slice(0, 4000) : undefined } });
  if (created) {
    void advanceRun(run.id, { deps }).catch((error) => logger.error("workflow run failed to advance", { projectId: run.projectId, runId: run.id, error: serializeError(error) }));
  }
  return run;
}

type Occurrence = { key: string; text?: string };

function matching(projectId: string, match: (trigger: TriggerDefinition) => Occurrence | undefined, deps: WorkflowDeps): WorkflowRun[] {
  const started: WorkflowRun[] = [];
  for (const definition of listStoredDefinitions().filter((entry) => entry.projectId === projectId && entry.enabled)) {
    for (const trigger of definition.triggers) {
      const occurrence = match(trigger);
      if (!occurrence) continue;
      const run = startFromTrigger(definition, trigger.kind, occurrence.key, { text: occurrence.text }, deps);
      if (run) started.push(run);
      break;
    }
  }
  return started;
}

const SEVERITY = { info: 0, warning: 1, critical: 2 } as const;

export function triggerFromSignal(signal: WorkflowSignal, deps: WorkflowDeps = {}): WorkflowRun[] {
  const { projectId } = signal;
  switch (signal.kind) {
    case "finding": {
      // A workflow's own playbook steps do not open incidents about themselves twice: the key names the finding.
      const run = getPlaybookRun(signal.runId);
      return matching(
        projectId,
        (trigger) =>
          trigger.kind === "finding" && trigger.findingKind === signal.findingKind && SEVERITY[signal.severity as keyof typeof SEVERITY] >= SEVERITY[trigger.severity]
            ? { key: `finding:${run?.playbookId}:${signal.title.toLowerCase().slice(0, 120)}:${new Date().toISOString().slice(0, 10)}`, text: signal.title }
            : undefined,
        deps
      );
    }
    case "integration_ready":
      return matching(projectId, (trigger) => (trigger.kind === "event" && trigger.event === "integration_ready" ? { key: `ready:${signal.head ?? "unknown"}` } : undefined), deps);
    case "feedback": {
      const feedback = getFeedback(signal.feedbackId);
      return matching(projectId, (trigger) => (trigger.kind === "event" && trigger.event === "feedback" ? { key: `feedback:${signal.feedbackId}`, text: feedback?.comment } : undefined), deps);
    }
    case "workflow_finished": {
      const source = getRun(signal.workflowRunId);
      return matching(
        projectId,
        (trigger) =>
          trigger.kind === "workflow" && trigger.templateKey === signal.templateKey && trigger.status === signal.status
            ? { key: `workflow:${signal.workflowRunId}`, text: `${source?.title ?? signal.templateKey} ${signal.status}` }
            : undefined,
        deps
      );
    }
    default:
      return [];
  }
}

export function triggerFromDispatchEvent(event: DispatchEvent, deps: WorkflowDeps = {}): WorkflowRun[] {
  // Events of one minute are one occurrence.
  const key = `event:${event.kind}:${new Date().toISOString().slice(0, 16)}`;
  return matching(event.projectId, (trigger) => (trigger.kind === "event" && trigger.event === event.kind ? { key } : undefined), deps);
}
