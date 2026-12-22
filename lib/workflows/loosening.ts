/**
 * In change delivery and release every edit to the steps is a person's decision: a `join`, an extra step or a rewired
 * edge can bypass a review as surely as removing it, so nothing about the graph is judged harmless by rule. Retry
 * limits, the budget, names and triggers stay automatic; switching the workflow off does not. Changing this file needs
 * a person (diffHardStopPaths in lib/playbooks/owner-review.ts).
 */
import type { StepDefinition, WorkflowDefinition } from "@/lib/workflows/types";

const PROTECTED: ReadonlySet<string> = new Set(["change-delivery", "release"]);

/** What of a step decides what runs, when and on whose word. Order of keys and of `needs` does not matter. */
function shape(step: StepDefinition): Record<string, string> {
  const sorted = (entries: Array<[string, unknown]>) => JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b)));
  return {
    kind: step.kind,
    role: step.role,
    uses: step.uses,
    needs: JSON.stringify([...step.needs].sort()),
    join: String(Boolean(step.join)),
    guard: String(Boolean(step.guard)),
    slot: step.slot ?? "",
    params: sorted(Object.entries(step.params ?? {})),
    "loop targets": sorted(Object.entries(step.loop ?? {}).map(([outcome, edge]) => [outcome, edge?.to]))
  };
}

/** Why the new definition needs a person; empty when it does not. */
export function loosenings(before: WorkflowDefinition, after: WorkflowDefinition): string[] {
  if (!PROTECTED.has(before.templateKey)) return [];
  const reasons: string[] = [];
  if (before.enabled && !after.enabled) reasons.push(`Switches off the ${before.name} workflow.`);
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
  return reasons;
}
