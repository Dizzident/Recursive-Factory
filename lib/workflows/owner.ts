/** The one place a workflow owner spends a Claude call: a real choice once the retry limit is reached. */
import { listPlaybooks } from "@/lib/mock-db";
import { usageLimitedUntil } from "@/lib/dispatch/usage-limit";
import { createOwnerRun, executeOwnerRun, guardOwnerRun } from "@/lib/playbooks/owner-run";
import { TEAM_MANAGER_GATES } from "@/lib/team-manager/gates";
import type { TeamManagerGates } from "@/lib/team-manager/gates";
import { getDefinition } from "@/lib/workflows/store";
import type { Playbook } from "@/lib/types";
import type { WorkflowDeps } from "@/lib/workflows/deps";
import type { StepDefinition, WorkflowRun } from "@/lib/workflows/types";

export interface OwnerQuestion {
  run: WorkflowRun;
  step: StepDefinition;
  reasons: string[];
  thread: string;
}

export interface OwnerChoice {
  decision: "retry" | "fail" | "ask";
  summary: string;
}

/**
 * The first of the workflow's owner roles the project has as a playbook. Installed playbooks and saved workflows keep
 * the Team Manager's owner key, so withdrawing choice E is checked here.
 */
export function workflowOwner(projectId: string, templateKey: string, gates: TeamManagerGates = TEAM_MANAGER_GATES): Playbook | undefined {
  const playbooks = listPlaybooks({ projectIds: [projectId] });
  for (const role of getDefinition(projectId, templateKey)?.ownerRoles ?? []) {
    if (role === "team-manager-owner" && !gates.E) continue;
    const found = playbooks.find((playbook) => playbook.templateKey === role);
    if (found) return found;
  }
  return undefined;
}

export async function decideWithOwner(question: OwnerQuestion, deps: WorkflowDeps): Promise<OwnerChoice> {
  const { run, step, reasons } = question;
  const owner = workflowOwner(run.projectId, run.templateKey);
  if (owner && (guardOwnerRun(owner) || usageLimitedUntil())) return { decision: "ask", summary: "The budget, failure or usage limit does not allow a call." };
  const record = owner
    ? createOwnerRun({
        playbookId: owner.id,
        record: {
          kind: "review",
          asker: { type: "system" },
          question: `You own the workflow "${run.title}". "${step.name}" reached its retry limit. approve = try once more; request_changes = stop the run; escalate = a person must decide.`
        },
        material: `Still wrong:\n${reasons.map((reason) => `- ${reason}`).join("\n")}\n\nThread:\n${question.thread}`
      })
    : undefined;
  if (!record) return { decision: "ask", summary: "No workflow owner is available to decide." };
  const outcome = await executeOwnerRun(record.id, deps.owner);
  if (!outcome.ok || !outcome.verdict) return { decision: "ask", summary: "The workflow owner could not decide." };
  const { decision, summary } = outcome.verdict;
  return { decision: decision === "approve" ? "retry" : decision === "request_changes" ? "fail" : "ask", summary };
}
