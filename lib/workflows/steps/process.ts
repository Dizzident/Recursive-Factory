/** Steps of the release, incident, feedback, feature and process-improvement workflows. They only call services. */
import { requestDecision } from "@/lib/autonomy/decisions";
import { routePendingProposals } from "@/lib/autonomy/proposals";
import { emitDispatchEvent } from "@/lib/dispatch/events";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { createImprovementTaskFromPlaybook, getAttentionItem, getImprovementTask, listPlaybookProposals, listPlaybooks, patchImprovementTask } from "@/lib/mock-db";
import { createOwnerRun, executeOwnerRun } from "@/lib/playbooks/owner-run";
import { redactText } from "@/lib/playbooks/text";
import type { StepHandler } from "@/lib/workflows/engine";

export const releaseReview: StepHandler = async ({ run, step, deps, thread, remember }) => {
  const owner = listPlaybooks({ projectIds: [run.projectId] }).find((playbook) => playbook.templateKey === step.params?.templateKey);
  if (!owner) return { status: "skipped", skip: "unavailable", detail: `There is no ${step.role} playbook in this project.` };
  const integration = getProjectIntegrationState(run.projectId);
  const record = createOwnerRun({
    playbookId: owner.id,
    record: { kind: "review", asker: { type: "system" }, question: "Release review: may the combined work on rf/integration go to the main branch?" },
    material: `Sessions merged into rf/integration: ${integration.mergedSessionIds.join(", ") || "none"} (head ${integration.head ?? "unknown"}).\n${integration.note ?? ""}\n\n${thread()}`
  });
  if (!record) return { status: "done", outcome: "escalate", summary: `The ${owner.name} review could not be started.` };
  remember({ ref: { playbookRunId: record.id } });
  const outcome = await executeOwnerRun(record.id, deps.owner);
  if (!outcome.ok || !outcome.verdict) return { status: "done", outcome: "escalate", summary: `The ${owner.name} could not review this.` };
  const verdict = outcome.verdict;
  return {
    status: "done",
    outcome: verdict.decision === "approve" ? "pass" : verdict.decision,
    summary: verdict.summary,
    reasons: verdict.decision === "request_changes" ? verdict.reasons : undefined,
    evidence: [{ label: `${owner.name} review`, href: `/playbooks/${owner.id}?run=${record.id}` }]
  };
};

/** After a failed post-deploy check the operator is asked to roll back; the failed run then opens an incident. */
export const releaseOutcome: StepHandler = ({ run, step, state }) => {
  const check = run.states.post_deploy;
  if (check?.status !== "done") return { status: "done", outcome: "failed", summary: "The release stopped before the deployment was checked." };
  if (check.outcome === "pass") return { status: "done", outcome: "pass", summary: "Released; the post-deploy check passed." };
  if (!state.ref?.decisionId) {
    const { item } = requestDecision({
      projectId: run.projectId,
      dedupeKey: `workflow:${run.id}:${step.id}:rollback`,
      title: `Roll back the release: ${run.title}`,
      question: "The check after the deployment failed. Please have the operator roll back, then confirm here.",
      context: `${check.detail ?? ""}\n\nThe app cannot roll back by itself.`,
      options: [
        { id: "done", label: "Rolled back", description: "The previous version runs again." },
        { id: "keep", label: "Keep it", description: "Leave the new version running." }
      ],
      ruleId: "deploy",
      severity: "critical",
      link: `/projects/${run.projectId}/workflows/${run.id}`,
      action: { type: "workflow_step", runId: run.id, stepId: step.id }
    });
    return { status: "waiting", awaitingPerson: true, ref: { decisionId: item.id }, detail: "Waiting for the rollback." };
  }
  const answer = getAttentionItem(state.ref.decisionId)?.decision?.answer;
  if (!answer) return { status: "waiting", awaitingPerson: true };
  return { status: "done", outcome: "failed", summary: answer.optionId === "done" ? "Rolled back after a failed post-deploy check." : "The failing release was kept by a person." };
};

/** Turns the thread into one queued task and lets the dispatcher (and so change delivery) pick it up. */
export const queueFix: StepHandler = ({ run, step, thread }) => {
  const task = createImprovementTaskFromPlaybook({
    projectId: run.projectId,
    runId: run.id,
    title: redactText(run.title).slice(0, 180),
    detail: redactText(run.subject.text ?? run.title),
    recommendation: thread().slice(-3000),
    labels: Number(step.params?.priority) >= 100 ? ["urgent"] : undefined
  });
  if (!task) return { status: "done", outcome: "pass", summary: "An open task for this already exists.", data: { taskIds: [] } };
  if (Number(step.params?.priority) >= 100) patchImprovementTask(task.id, { priority: 100 });
  emitDispatchEvent(run.projectId, "tasks_queued");
  return { status: "done", outcome: "pass", summary: `Queued ${task.id} for change delivery.`, data: { taskIds: [task.id] } };
};

/** The task that now carries the work: queue triage may have merged it into another or closed it as already fixed. */
function carrierOf(taskId: string) {
  const seen = new Set<string>();
  let task = getImprovementTask(taskId);
  while (task && !seen.has(task.id)) {
    seen.add(task.id);
    const next = task.status === "rejected" ? task.mergedIntoTaskId ?? task.closedAsFixedByTaskId : undefined;
    if (!next) break;
    task = getImprovementTask(next) ?? task;
  }
  return task;
}

export const tasksDelivered: StepHandler = ({ run, step }) => {
  const ids = step.needs.flatMap((need) => (run.states[need]?.data?.taskIds as string[] | undefined) ?? []);
  const tasks = ids.map(carrierOf).filter((task) => task !== undefined);
  if (tasks.some((task) => task.status === "rejected" || task.dispatchState === "declined")) {
    return { status: "done", outcome: "failed", summary: "A task of this work was rejected." };
  }
  const open = tasks.filter((task) => task.status !== "deployed");
  if (open.length) return { status: "waiting", detail: `Waiting for ${open.map((task) => task.id).join(", ")}.` };
  return { status: "done", outcome: "pass", summary: tasks.length ? `Delivered: ${ids.join(", ")}.` : "There were no tasks to deliver." };
};

export const dispatch: StepHandler = ({ run }) => {
  emitDispatchEvent(run.projectId, "tasks_queued");
  return { status: "done", outcome: "pass", summary: "Asked the dispatcher to look at the queue; each batch gets its own change delivery run." };
};

/** Asks only when the design came back unsure (low confidence). */
export const clarify: StepHandler = ({ run, step, state }) => {
  if (state.ref?.decisionId) {
    const answer = getAttentionItem(state.ref.decisionId)?.decision?.answer;
    if (!answer) return { status: "waiting", awaitingPerson: true };
    return answer.optionId === "answer"
      ? { status: "done", outcome: "pass", summary: `Clarified: ${answer.text}` }
      : { status: "done", outcome: "failed", summary: "Stopped instead of clarifying." };
  }
  const design = run.states[step.needs[0]];
  if (design.data?.confidence !== "low") return { status: "skipped", skip: "not_needed", detail: "The design was clear enough." };
  const { item } = requestDecision({
    projectId: run.projectId,
    dedupeKey: `workflow:${run.id}:${step.id}:${state.rounds}`,
    title: `Clarify the feature: ${run.title}`,
    question: "The Architect is not sure what you mean. Can you say more?",
    context: design.detail ?? "",
    options: [
      { id: "answer", label: "Answer", description: "Your answer goes into the work.", needsText: true },
      { id: "stop", label: "Stop", description: "Do not build this." }
    ],
    ruleId: "agent_question",
    link: `/projects/${run.projectId}/workflows/${run.id}`,
    action: { type: "workflow_step", runId: run.id, stepId: step.id }
  });
  return { status: "waiting", awaitingPerson: true, ref: { decisionId: item.id } };
};

export const backlog: StepHandler = ({ run, step }) => {
  const pending = listPlaybookProposals({ projectId: run.projectId, status: "pending" }).sort((a, b) => b.grade.priority - a.grade.priority);
  const threshold = Number(step.params?.threshold ?? "3");
  if (pending.length < threshold && run.trigger.kind !== "manual") {
    return { status: "done", outcome: "failed", summary: `Only ${pending.length} proposals are pending (threshold ${threshold}).` };
  }
  return { status: "done", outcome: "pass", summary: `Backlog by priority: ${pending.map((proposal) => `${proposal.id} (${proposal.grade.priority})`).join(", ") || "empty"}.` };
};

export const applyProposals: StepHandler = ({ run }) => {
  const mine = new Set(listPlaybookProposals({ projectId: run.projectId, status: "pending" }).map((proposal) => proposal.id));
  const routed = Object.entries(routePendingProposals()).filter(([id]) => mine.has(id));
  return { status: "done", outcome: "pass", summary: routed.length ? `Routed by your policy: ${routed.map(([id, outcome]) => `${id} ${outcome}`).join(", ")}.` : "No proposal needed routing." };
};
