/** Changes people make to a project's workflows. Callers authorise; loosening goes through a decision. */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision } from "@/lib/autonomy/decisions";
import { getLogger } from "@/lib/logging/logger";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import { loosenings } from "@/lib/workflows/loosening";
import { syncWorkflowSchedules } from "@/lib/workflows/schedule";
import { validateDefinition } from "@/lib/workflows/validate";
import { definitionId, getDefinition, saveDefinition } from "@/lib/workflows/store";
import type { StepDefinition, TriggerDefinition, WorkflowDefinition } from "@/lib/workflows/types";

const logger = getLogger("workflows.editing");

export interface WorkflowPatch extends Record<string, unknown> {
  enabled?: boolean;
  budgetUsd?: number;
  /** Retry limit per loop edge, by step id. */
  retryLimits?: Record<string, number>;
  /** Admin-only graph edit. */
  steps?: StepDefinition[];
  triggers?: TriggerDefinition[];
}

export function applyPatch(definition: WorkflowDefinition, patch: WorkflowPatch): WorkflowDefinition {
  const steps = (patch.steps ?? definition.steps).map((step) => {
    const limit = patch.retryLimits?.[step.id];
    if (limit === undefined || !step.loop) return step;
    return { ...step, loop: Object.fromEntries(Object.entries(step.loop).map(([outcome, edge]) => [outcome, { ...edge!, limit }])) };
  });
  return {
    ...definition,
    steps,
    triggers: patch.triggers ?? definition.triggers,
    enabled: patch.enabled ?? definition.enabled,
    budgetUsd: patch.budgetUsd ?? definition.budgetUsd
  };
}

export type ChangeResult = { status: "saved"; definition: WorkflowDefinition } | { status: "asked"; decisionId: string; reasons: string[] } | { status: "invalid"; errors: string[] };

function save(definition: WorkflowDefinition, userId: string, note: string): ChangeResult {
  const saved = saveDefinition(definition, userId, note);
  if (!saved.ok) return { status: "invalid", errors: saved.errors };
  recordAutopilotEvent({ projectId: definition.projectId, actor: userId, ruleId: "workflow", kind: "recorded", summary: `Changed the workflow ${definition.name}`, outcome: note });
  syncWorkflowSchedules();
  syncPlaybookSchedules();
  logger.info("workflow changed", { projectId: definition.projectId, workflowId: definition.id, version: saved.value.version, userId });
  return { status: "saved", definition: saved.value };
}

export function changeWorkflow(projectId: string, templateKey: string, patch: WorkflowPatch, userId: string): ChangeResult {
  const current = getDefinition(projectId, templateKey);
  if (!current) return { status: "invalid", errors: ["There is no such workflow."] };
  const next = applyPatch(current, patch);
  const validated = validateDefinition(next);
  if (validated.length) return { status: "invalid", errors: validated };
  const reasons = loosenings(current, next);
  if (!reasons.length) return save(next, userId, "Edited.");
  const { item } = requestDecision({
    projectId,
    dedupeKey: `workflow_change:${current.id}:${current.version}:${Date.now().toString(36)}`,
    title: `Loosen the ${current.name} workflow?`,
    question: "This change removes or bypasses a review or a check. Should it be applied?",
    context: reasons.map((reason) => `- ${reason}`).join("\n"),
    options: [
      { id: "approve", label: "Apply it", description: "Work goes through fewer checks from now on." },
      { id: "reject", label: "Keep as it is", description: "Nothing changes." }
    ],
    ruleId: "hard_stop:policy_change",
    action: { type: "workflow_change", workflowId: current.id, patch, requestedByUserId: userId }
  });
  return { status: "asked", decisionId: item.id, reasons };
}

export function applyApprovedWorkflowChange(projectId: string, workflowId: string, patch: Record<string, unknown>, userId: string): string {
  const templateKey = workflowId.slice(3, workflowId.length - projectId.length - 1);
  const current = workflowId === definitionId(projectId, templateKey) ? getDefinition(projectId, templateKey) : undefined;
  if (!current) return "The workflow no longer exists.";
  const result = save(applyPatch(current, patch as WorkflowPatch), userId, "Loosened after a person's approval.");
  return result.status === "saved" ? `Applied as version ${result.definition.version}.` : "The change was no longer valid and was not applied.";
}
