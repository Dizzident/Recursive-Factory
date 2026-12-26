"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireProjectAccess } from "@/lib/access-control";
import { requireRole } from "@/lib/auth";
import { errorCodes } from "@/lib/error-messages";
import { getLogger } from "@/lib/logging/logger";
import { getImprovementTask, improvementTaskProjectId, getPlaybook, getPlaybookProposal, applyPipelineDecision } from "@/lib/mock-db";
import { canAccessPlaybookProject } from "@/lib/playbooks/access";
import { approveProposalAndSchedule, rejectProposal } from "@/lib/playbooks/service";
import type { ImprovementTask } from "@/lib/types";

const logger = getLogger("action.improvement-pipeline");
const TASK_STATUSES: readonly ImprovementTask["status"][] = ["queued", "testing", "approved", "deployed", "rejected"];

function isTaskStatus(value: string): value is ImprovementTask["status"] {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

export async function updateTaskStatusAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/improvement-pipeline#updateTaskStatus" }, async (_log, setMeta) => {
    const actor = await requireRole(["power_user", "admin"]);
    setMeta({ userId: actor.id });

    const taskId = String(formData.get("taskId") || "");
    const status = String(formData.get("status") || "");

    const task = taskId ? getImprovementTask(taskId) : undefined;
    if (!task || !isTaskStatus(status)) {
      redirect("/improvement-pipeline?error=invalid_update");
    }
    // Only members of the task's project change it; a task that belongs to no project cannot be changed here.
    const projectId = improvementTaskProjectId(task);
    if (!projectId) {
      redirect("/improvement-pipeline?error=invalid_update");
    }
    setMeta({ projectId });
    await requireProjectAccess(projectId);
    // Playbook updates change a live playbook: they are decided through their proposal (approve / reject with a reason).
    if (task.type === "playbook_update") {
      redirect(`/improvement-pipeline?taskId=${encodeURIComponent(taskId)}&error=use_proposal_actions`);
    }

    setMeta({ taskId, status });
    if (!applyPipelineDecision(taskId, status)) {
      setMeta({ rejected: "task_state_refused" });
      redirect(`/improvement-pipeline?taskId=${encodeURIComponent(taskId)}&error=task_state_refused`);
    }
    redirect(`/improvement-pipeline?taskId=${encodeURIComponent(taskId)}&filter=all&toast=task_updated`);
  });
}

/** Proposal and its playbook, only for a power user or admin with access to the playbook's project. */
function proposalForActor(actor: Parameters<typeof canAccessPlaybookProject>[0], proposalId: string) {
  const proposal = proposalId ? getPlaybookProposal(proposalId) : undefined;
  const playbook = proposal ? getPlaybook(proposal.playbookId) : undefined;
  if (!proposal || !playbook || !canAccessPlaybookProject(actor, playbook.projectId)) {
    redirect("/improvement-pipeline?error=invalid_update");
  }
  return { proposal, playbook };
}

export async function approvePlaybookProposalAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/improvement-pipeline#approveProposal" }, async (_log, setMeta) => {
    const actor = await requireRole(["power_user", "admin"]);
    setMeta({ userId: actor.id });
    const { proposal, playbook } = proposalForActor(actor, String(formData.get("proposalId") || ""));
    setMeta({ proposalId: proposal.id, playbookId: playbook.id, projectId: playbook.projectId });
    const result = approveProposalAndSchedule(proposal.id, actor.id, "answered");
    const task = encodeURIComponent(proposal.taskId);
    redirect(result.ok ? `/improvement-pipeline?taskId=${task}&filter=all&toast=task_updated` : `/improvement-pipeline?taskId=${task}&error=${encodeURIComponent(errorCodes(result.errors ?? [result.error]))}`);
  });
}

export async function rejectPlaybookProposalAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/improvement-pipeline#rejectProposal" }, async (_log, setMeta) => {
    const actor = await requireRole(["power_user", "admin"]);
    setMeta({ userId: actor.id });
    const { proposal, playbook } = proposalForActor(actor, String(formData.get("proposalId") || ""));
    setMeta({ proposalId: proposal.id, playbookId: playbook.id, projectId: playbook.projectId });
    const result = rejectProposal(proposal.id, actor.id, String(formData.get("reason") || ""));
    const task = encodeURIComponent(proposal.taskId);
    redirect(result.ok ? `/improvement-pipeline?taskId=${task}&filter=all&toast=task_updated` : `/improvement-pipeline?taskId=${task}&error=${encodeURIComponent(errorCodes(result.errors ?? [result.error]))}`);
  });
}
