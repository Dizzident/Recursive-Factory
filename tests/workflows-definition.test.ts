import { describe, expect, it } from "vitest";

import { diffHardStopPaths } from "@/lib/playbooks/owner-review";
import { loosenings } from "@/lib/workflows/loosening";
import { builtinDefinition } from "@/lib/workflows/store";
import { WORKFLOW_TEMPLATES } from "@/lib/workflows/templates";
import { validateDefinition } from "@/lib/workflows/validate";
import type { StepDefinition, WorkflowDefinition } from "@/lib/workflows/types";

const step = (id: string, needs: string[] = [], extra: Partial<StepDefinition> = {}): StepDefinition => ({ id, name: id, role: id, kind: "gate", uses: "report", needs, ...extra });
const check = (steps: StepDefinition[]) => validateDefinition({ steps, triggers: [], budgetUsd: 1 }).join(" ");
const delivery = () => builtinDefinition("p-x", "change-delivery")!;
const edit = (definition: WorkflowDefinition, change: (steps: StepDefinition[]) => StepDefinition[]) => ({ ...definition, steps: change(structuredClone(definition.steps)) });

describe("workflow definitions", () => {
  it("ships eight valid templates", () => {
    expect(WORKFLOW_TEMPLATES).toHaveLength(8);
    for (const template of WORKFLOW_TEMPLATES) expect([template.templateKey, validateDefinition(template)]).toEqual([template.templateKey, []]);
  });

  it("rejects cycles, unknown targets, forward loops and unbounded loops", () => {
    expect(check([step("a", ["b"]), step("b", ["a"])])).toMatch(/circle/);
    expect(check([step("a", ["nope"])])).toMatch(/unknown step "nope"/);
    expect(check([step("a", [], { loop: { failed: { to: "b", limit: 1 } } }), step("b", ["a"])])).toMatch(/earlier step/);
    expect(check([step("a"), step("b", ["a"], { loop: { failed: { to: "a", limit: 1000 } } })])).toMatch(/retry limit/);
    expect(check([step("a", [], { uses: "shell" })])).toMatch(/unknown handler/);
    expect(check([step("a"), step("b", ["a"], { loop: { request_changes: { to: "a", limit: 2 } } })])).toBe("");
  });
});

describe("policy loosening", () => {
  it("flags every change to the steps of delivery, and switching it off", () => {
    const before = delivery();
    const without = edit(before, (steps) => steps.filter((entry) => entry.id !== "security_review").map((entry) => ({ ...entry, needs: entry.needs.filter((need) => need !== "security_review") })));
    expect(loosenings(before, without, 20).join()).toMatch(/Removes "Security review"/);
    const slot = edit(before, (steps) => steps.map((entry) => (entry.id === "architect_review" ? { ...entry, uses: "slot", slot: "later" } : entry)));
    expect(loosenings(before, slot, 20).join()).toMatch(/Architect review/);
    const bypass = edit(before, (steps) => steps.map((entry) => (entry.id === "integrate" ? { ...entry, needs: ["develop"] } : entry)));
    expect(loosenings(before, bypass, 20).join()).toMatch(/Changes "Integrate": needs/);
    const early = edit(before, (steps) => steps.map((entry) => (entry.id === "security_review" ? { ...entry, needs: [] } : entry)));
    expect(loosenings(before, early, 20).join()).toMatch(/Changes "Security review": needs/);
    expect(loosenings(before, { ...before, enabled: false }, 20).join()).toMatch(/Switches off/);
  });

  it("asks about added steps, triggers and retry limits; lets names and budgets within the spend limit through", () => {
    const before = delivery();
    const extra = edit(before, (steps) => [...steps, step("extra", ["checks"])]);
    expect(loosenings(before, extra, 20).join()).toMatch(/Adds "/);
    const harmless = edit(before, (steps) => steps.map((entry) => ({ ...entry, name: `${entry.name}!`, needs: [...entry.needs].reverse() })));
    expect(loosenings(before, { ...harmless, budgetUsd: 20 }, 20)).toEqual([]);
    const limits = edit(before, (steps) => steps.map((entry) => ({ ...entry, loop: entry.loop && { request_changes: { to: entry.loop.request_changes!.to, limit: 1 } } })));
    expect(loosenings(before, limits, 20).join()).toMatch(/retry limit/);
    expect(loosenings(before, { ...before, triggers: [] }, 20).join()).toMatch(/starts it/);
    expect(loosenings(before, { ...before, budgetUsd: 21 }, 20).join()).toMatch(/spend limit/);
    const daily = builtinDefinition("p-x", "daily-cycle")!;
    expect(loosenings(daily, { ...daily, enabled: false, budgetUsd: 500, steps: daily.steps.slice(1) }, 20)).toEqual([]);
  });

  it("has the code that reads and gates plans behind a hard stop too", () => {
    const guarded = ["lib/autonomy/hard-stops.ts", "lib/autonomy/policy-intent.ts", "lib/autonomy/dispatcher.ts", "lib/playbooks/owner-review.ts", "lib/playbooks/owner-run.ts", "lib/playbooks/policy-diff.ts"];
    expect(diffHardStopPaths([...guarded, "lib/autonomy/guards.ts", "lib/playbooks/text.ts"])).toEqual(guarded);
  });

  it("is itself behind a hard stop", () => {
    expect(diffHardStopPaths(["lib/workflows/templates.ts", "lib/workflows/loosening.ts", "lib/workflows/engine.ts"])).toEqual(["lib/workflows/templates.ts", "lib/workflows/loosening.ts"]);
  });
});
