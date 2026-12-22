/** Changes people make to a project's workflows. Callers authorise; protected edits go through a decision. */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision } from "@/lib/autonomy/decisions";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { getLogger } from "@/lib/logging/logger";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import { loosenings } from "@/lib/workflows/loosening";
import { syncWorkflowSchedules } from "@/lib/workflows/schedule";
import { MAX_LOOP_LIMIT, validateDefinition } from "@/lib/workflows/validate";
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

/** The limits of the settings form, checked here so that no caller can get past them. */
export const BUDGET_LIMITS = { min: 0.5, max: 500 };

function patchErrors(patch: WorkflowPatch): string[] {
  const errors: string[] = [];
  const { budgetUsd, retryLimits, enabled } = patch;
  if (budgetUsd !== undefined && !(Number.isFinite(budgetUsd) && budgetUsd >= BUDGET_LIMITS.min && budgetUsd <= BUDGET_LIMITS.max)) {
    errors.push(`The run budget must be between $${BUDGET_LIMITS.min} and $${BUDGET_LIMITS.max}.`);
  }
  if (Object.values(retryLimits ?? {}).some((limit) => !(Number.isInteger(limit) && limit >= 0 && limit <= MAX_LOOP_LIMIT))) {
    errors.push(`A retry limit must be a whole number from 0 to ${MAX_LOOP_LIMIT}.`);
  }
  if (enabled !== undefined && typeof enabled !== "boolean") errors.push("Enabled must be on or off.");
  return errors;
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
  const invalid = patchErrors(patch);
  if (invalid.length) return { status: "invalid", errors: invalid };
  const next = applyPatch(current, patch);
  const validated = validateDefinition(next);
  if (validated.length) return { status: "invalid", errors: validated };
  const { spend } = loadPolicy(projectId).rules;
  const reasons = loosenings(current, next, Math.min(spend.dailyUsd, spend.monthlyUsd));
  if (!reasons.length) return save(next, userId, "Edited.");
  const { item } = requestDecision({
    projectId,
    dedupeKey: `workflow_change:${current.id}:${current.version}:${Date.now().toString(36)}`,
    title: `Change the ${current.name} workflow?`,
    question: "This change needs a second person: another administrator has to approve it. Should it be applied?",
    context: reasons.map((reason) => `- ${reason}`).join("\n"),
    options: [
      { id: "approve", label: "Apply it", description: "The change takes effect for new runs." },
      { id: "reject", label: "Keep as it is", description: "Nothing changes." }
    ],
    ruleId: "hard_stop:policy_change",
    action: { type: "workflow_change", workflowId: current.id, version: current.version, patch, requestedByUserId: userId }
  });
  return { status: "asked", decisionId: item.id, reasons };
}

export function applyApprovedWorkflowChange(projectId: string, workflowId: string, patch: Record<string, unknown>, userId: string, version: number): string {
  const templateKey = workflowId.slice(3, workflowId.length - projectId.length - 1);
  const current = workflowId === definitionId(projectId, templateKey) ? getDefinition(projectId, templateKey) : undefined;
  if (!current) return "The workflow no longer exists.";
  // The question was about the version of that moment; applying it to a later one could undo later edits.
  if (current.version !== version) return "The workflow was changed after this question was asked, so nothing was applied. Make the edit again.";
  const result = save(applyPatch(current, patch as WorkflowPatch), userId, "Applied after a person's approval.");
  return result.status === "saved" ? `Applied as version ${result.definition.version}.` : "The change was no longer valid and was not applied.";
}
