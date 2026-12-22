/**
 * Which edits of change delivery and release wait for a person: the table in docs/WORKFLOWS.md. Any step edit can
 * bypass a review (a `join`, an extra step, a rewired edge), so nothing about the graph is judged harmless by rule;
 * the same goes for triggers, retry limits and switching off. Only the budget within the project's spend limits,
 * step names and switching on apply at once. Changing this file needs a person (diffHardStopPaths in
 * lib/playbooks/owner-review.ts).
 */
import type { StepDefinition, TriggerDefinition, WorkflowDefinition } from "@/lib/workflows/types";

const PROTECTED: ReadonlySet<string> = new Set(["change-delivery", "release"]);

const sorted = (entries: Array<[string, unknown]>) => JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b)));

const triggerSet = (triggers: TriggerDefinition[]) => JSON.stringify(triggers.map((trigger) => sorted(Object.entries(trigger))).sort());

/** What of a step decides what runs, when and on whose word. Order of keys and of `needs` does not matter. */
function shape(step: StepDefinition): Record<string, string> {
  return {
    kind: step.kind,
    role: step.role,
    uses: step.uses,
    needs: JSON.stringify([...step.needs].sort()),
    join: String(Boolean(step.join)),
    guard: String(Boolean(step.guard)),
    slot: step.slot ?? "",
    params: sorted(Object.entries(step.params ?? {})),
    "loop targets": sorted(Object.entries(step.loop ?? {}).map(([outcome, edge]) => [outcome, edge?.to])),
    "retry limit": sorted(Object.entries(step.loop ?? {}).map(([outcome, edge]) => [outcome, edge?.limit]))
  };
}

/** Why the new definition needs a person; empty when it does not. */
export function loosenings(before: WorkflowDefinition, after: WorkflowDefinition, spendLimitUsd: number): string[] {
  if (!PROTECTED.has(before.templateKey)) return [];
  const reasons: string[] = [];
  if (before.enabled && !after.enabled) reasons.push(`Switches off the ${before.name} workflow.`);
  if (triggerSet(before.triggers) !== triggerSet(after.triggers)) reasons.push("Changes what starts it.");
  if (after.budgetUsd !== before.budgetUsd && after.budgetUsd > spendLimitUsd) {
    reasons.push(`Sets the run budget to $${after.budgetUsd}, above the project's spend limit of $${spendLimitUsd}.`);
  }
  const next = new Map(after.steps.map((step) => [step.id, step]));
  const known = new Set(before.steps.map((step) => step.id));
  for (const step of before.steps) {
    const changed = next.get(step.id);
    if (!changed) {
      reasons.push(`Removes "${step.name}".`);
      continue;
    }
    const was = shape(step);
    const is = shape(changed);
    const fields = Object.keys(was).filter((field) => was[field] !== is[field]);
    if (fields.length) reasons.push(`Changes "${step.name}": ${fields.join(", ")}.`);
  }
  for (const step of after.steps.filter((entry) => !known.has(entry.id))) reasons.push(`Adds "${step.name}".`);
  const kept = before.steps.filter((step) => next.has(step.id)).map((step) => step.id);
  const listed = after.steps.filter((step) => known.has(step.id)).map((step) => step.id);
  if (kept.join() !== listed.join()) reasons.push("Reorders the steps.");
  return reasons;
}
