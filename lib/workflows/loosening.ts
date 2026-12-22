/**
 * Removing or bypassing a review or a gate of change delivery or release is a policy loosening: always a person's
 * decision. Changing this file needs a person (diffHardStopPaths in lib/playbooks/owner-review.ts).
 */
import { ancestorsOf } from "@/lib/workflows/validate";
import type { StepDefinition, WorkflowDefinition } from "@/lib/workflows/types";

const PROTECTED: ReadonlySet<string> = new Set(["change-delivery", "release"]);

/** The step that makes the work count: everything that guards it must stay before it. */
const EFFECT: Record<string, string> = { "change-delivery": "integrate", release: "deploy" };

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Why the new definition is looser than the old one; empty when it is not. */
export function loosenings(before: WorkflowDefinition, after: WorkflowDefinition): string[] {
  if (!PROTECTED.has(before.templateKey)) return [];
  const reasons: string[] = [];
  if (before.enabled && !after.enabled) reasons.push(`Switches off the ${before.name} workflow.`);
  const next = new Map<string, StepDefinition>(after.steps.map((step) => [step.id, step]));
  const effect = EFFECT[before.templateKey];
  const beforeEffect = ancestorsOf(before.steps, effect);
  const afterEffect = ancestorsOf(after.steps, effect);
  for (const step of before.steps.filter((entry) => entry.guard)) {
    const changed = next.get(step.id);
    if (!changed) {
      reasons.push(`Removes "${step.name}".`);
      continue;
    }
    if (!changed.guard || changed.uses !== step.uses || changed.kind !== step.kind || !same(changed.params, step.params) || (changed.slot && !step.slot)) {
      reasons.push(`Changes what "${step.name}" does.`);
    }
    if (beforeEffect.has(step.id) && (!next.has(effect) || !afterEffect.has(step.id))) {
      reasons.push(`"${step.name}" no longer comes before the work takes effect.`);
    }
    // A guard must keep waiting for what it waited for, or it judges less than it did.
    const lost = [...ancestorsOf(before.steps, step.id)].filter((id) => !ancestorsOf(after.steps, step.id).has(id));
    if (lost.length) reasons.push(`"${step.name}" no longer waits for ${lost.join(", ")}.`);
  }
  return reasons;
}
