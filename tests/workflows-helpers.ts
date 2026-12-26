import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { installOwnerTemplatesForProject, listPlaybooks } from "@/lib/mock-db";
import { tickWorkflows } from "@/lib/workflows/controller";
import type { WorkflowDeps } from "@/lib/workflows/deps";
import { getDefinition, getRun, saveDefinition } from "@/lib/workflows/store";
import type { StepDefinition, WorkflowDefinition, WorkflowRun } from "@/lib/workflows/types";
import { PROJECT } from "./autonomy-helpers";

export function installOwners() {
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  return listPlaybooks({ projectIds: [PROJECT] });
}

export type Verdict = { decision: "approve" | "request_changes" | "escalate"; summary: string; reasons?: string[]; findings?: Array<Record<string, unknown>>; question?: unknown; unnamedLoosenings?: unknown[] };
/** What an owner adds to `escalate` when its question is one the operator may answer. */
export const ORDINARY = { kind: "ordinary", loosenings: [], hardStops: [] };

/** A fake Claude for owner runs: the verdict depends on whose system prompt it is (Quality Manager, Security, UX Designer, Architect). */
export function ownerVerdicts(map: { architect?: () => Verdict; security?: () => Verdict; ux?: () => Verdict; quality?: () => Verdict }, seen: ClaudeOneShotInput[] = []) {
  return async (input: ClaudeOneShotInput) => {
    seen.push(input);
    const system = input.systemPrompt ?? "";
    const verdict = system.includes("docs/quality/") ? map.quality : system.includes("docs/security/") ? map.security : system.includes("docs/design/") ? map.ux : map.architect;
    if (!verdict) return { ok: false as const, code: "claude_error" as const, reason: "down" };
    return { ok: true as const, text: JSON.stringify(verdict()), costUsd: 0.05 };
  };
}

/** Security also compares the named loosenings with the diff (decision 0060): an approval here found none unnamed. */
export const approve = (summary = "Fine."): Verdict => ({ decision: "approve", summary, unnamedLoosenings: [] });
export const changes = (...reasons: string[]): Verdict => ({ decision: "request_changes", summary: "Not yet.", reasons });

const review = (id: string, templateKey: string, needs: string[]): StepDefinition => ({ id, name: `${id} review`, role: id, kind: "owner", uses: "release_review", params: { templateKey }, needs });

/** prepare -> (architect || security) -> combine, which sends changes back to prepare. */
export function reviewLoopSteps(limit: number): StepDefinition[] {
  return [
    { id: "prepare", name: "Prepare", role: "developer", kind: "gate", uses: "report", needs: [] },
    review("architect", "architect-owner", ["prepare"]),
    review("security", "security-owner", ["prepare"]),
    { id: "combine", name: "Combine", role: "policy", kind: "gate", uses: "join", needs: ["architect", "security"], join: true, loop: { request_changes: { to: "prepare", limit } } },
    { id: "ship", name: "Ship", role: "merge", kind: "action", uses: "report", needs: ["combine"] }
  ];
}

export function customDefinition(steps: StepDefinition[], templateKey = "release", projectId = PROJECT): WorkflowDefinition {
  const saved = saveDefinition({ ...getDefinition(projectId, templateKey)!, steps, enabled: true, triggers: [{ kind: "manual" }] }, "test", "test");
  if (!saved.ok) throw new Error(saved.errors.join(" "));
  return saved.value;
}

/** Lets background playbook runs finish and ticks until the run stops moving. */
export async function drive(runId: string, deps: WorkflowDeps, rounds = 8): Promise<WorkflowRun> {
  for (let round = 0; round < rounds; round += 1) {
    await waitForBackgroundJobsForTests();
    await tickWorkflows(deps);
    const run = getRun(runId)!;
    if (run.status !== "running") return run;
  }
  return getRun(runId)!;
}
