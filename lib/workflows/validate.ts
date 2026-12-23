import { validateCron } from "@/lib/cron";
import { HANDLER_IDS } from "@/lib/workflows/handler-ids";
import { MAX_STEPS } from "@/lib/workflows/limits";
import { STEP_KINDS } from "@/lib/workflows/types";
import type { StepDefinition, WorkflowDefinition } from "@/lib/workflows/types";

export { MAX_STEPS };
export const MAX_LOOP_LIMIT = 10;

/** Every step a step depends on, directly or not. Assumes an acyclic graph (cycles are reported by validation). */
export function ancestorsOf(steps: readonly StepDefinition[], id: string): Set<string> {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const seen = new Set<string>();
  const visit = (current: string) => {
    for (const need of byId.get(current)?.needs ?? []) {
      if (!seen.has(need)) {
        seen.add(need);
        visit(need);
      }
    }
  };
  visit(id);
  return seen;
}

/** `needs` must form a DAG; the only way back is a bounded loop edge to an earlier step. */
export function validateDefinition(definition: Pick<WorkflowDefinition, "steps" | "triggers" | "budgetUsd">): string[] {
  const errors: string[] = [];
  const { steps } = definition;
  if (!steps.length || steps.length > MAX_STEPS) errors.push(`A workflow needs between 1 and ${MAX_STEPS} steps.`);
  const ids = new Set<string>();
  for (const step of steps) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(step.id)) errors.push(`Step id "${step.id}" must be lower case letters, digits and underscores.`);
    if (ids.has(step.id)) errors.push(`Step id "${step.id}" is used twice.`);
    ids.add(step.id);
    if (!STEP_KINDS.includes(step.kind)) errors.push(`Step ${step.id} has an unknown kind.`);
    if (step.uses && !(HANDLER_IDS as readonly string[]).includes(step.uses)) errors.push(`Step ${step.id} uses an unknown handler "${step.uses}".`);
    if (!step.name || !step.role || !step.uses) errors.push(`Step ${step.id} needs a name, a role and a handler.`);
  }
  for (const step of steps) {
    for (const need of step.needs) {
      if (!ids.has(need)) errors.push(`Step ${step.id} needs unknown step "${need}".`);
    }
  }
  // Cycle check over `needs` (Kahn).
  const remaining = new Map(steps.map((step) => [step.id, new Set(step.needs.filter((need) => ids.has(need)))]));
  for (let progressed = true; progressed; ) {
    progressed = false;
    for (const [id, needs] of remaining) {
      if (![...needs].some((need) => remaining.has(need))) {
        remaining.delete(id);
        progressed = true;
      }
    }
  }
  if (remaining.size) errors.push(`These steps depend on each other in a circle: ${[...remaining.keys()].join(", ")}.`);
  for (const step of steps) {
    for (const [outcome, edge] of Object.entries(step.loop ?? {})) {
      if (!edge) continue;
      if (!ids.has(edge.to)) errors.push(`Step ${step.id} sends ${outcome} to unknown step "${edge.to}".`);
      else if (edge.to !== step.id && !ancestorsOf(steps, step.id).has(edge.to)) errors.push(`Step ${step.id} can only send ${outcome} back to an earlier step, not "${edge.to}".`);
      if (!Number.isInteger(edge.limit) || edge.limit < 0 || edge.limit > MAX_LOOP_LIMIT) errors.push(`Step ${step.id}: the retry limit must be 0 to ${MAX_LOOP_LIMIT}.`);
    }
  }
  for (const trigger of definition.triggers) {
    if (!["cron", "event", "finding", "workflow", "manual"].includes(trigger.kind)) errors.push("A trigger has an unknown kind.");
    if (trigger.kind === "cron" && validateCron(trigger.cron)) errors.push(`"${trigger.cron}" is not a valid cron expression.`);
  }
  if (!Number.isFinite(definition.budgetUsd) || definition.budgetUsd <= 0 || definition.budgetUsd > 500) errors.push("The run budget must be between $0 and $500.");
  return errors;
}
