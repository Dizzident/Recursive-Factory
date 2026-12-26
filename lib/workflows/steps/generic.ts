import { checkSpend } from "@/lib/autonomy/guards";
import { requestDecisionAgain } from "@/lib/autonomy/decisions";
import { answeredSentence } from "@/lib/autonomy/labels";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { getAttentionItem, getPlaybookRun, listPlaybookRuns, listPlaybooks } from "@/lib/mock-db";
import { createOwnerRun, executeOwnerRun } from "@/lib/playbooks/owner-run";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import { QUALITY_MANAGER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import type { PlaybookRun } from "@/lib/types";
import type { StepHandler, StepResult } from "@/lib/workflows/engine";

export const slot: StepHandler = ({ step }) => ({ status: "skipped", skip: "unavailable", detail: step.slot ?? "Nothing runs in this step yet." });

function playbookFor(projectId: string, templateKey: string | undefined) {
  return listPlaybooks({ projectIds: [projectId] }).find((playbook) => playbook.templateKey === templateKey);
}

function resultOfRun(run: PlaybookRun, name: string, failOnFailing: boolean): StepResult {
  if (run.status === "queued" || run.status === "running") return { status: "waiting", ref: { playbookRunId: run.id }, detail: `${name} is ${run.status}.` };
  const evidence = [{ label: `${name} run`, href: `/playbooks/${run.playbookId}?run=${run.id}` }];
  if (run.status !== "completed" || !run.report) {
    return { status: "done", outcome: "failed", summary: `${name} did not finish: ${run.error ?? run.status}`.slice(0, 600), evidence };
  }
  const outcome = failOnFailing && run.report.health === "failing" ? "failed" : "pass";
  return { status: "done", outcome, summary: `Health ${run.report.health}: ${run.report.summary}`, evidence };
}

/** Runs a playbook once per step round; after a restart it attaches to that run, or re-runs one that was orphaned. */
export const playbook: StepHandler = ({ run, step, state, deps, thread, now }) => {
  const target = playbookFor(run.projectId, step.params?.templateKey);
  const failOnFailing = step.params?.failOnFailing === "true";
  const key = `${run.id}:${step.id}:${state.attempts}`;
  const existing = state.ref?.playbookRunId ? getPlaybookRun(state.ref.playbookRunId) : target ? listPlaybookRuns(target.id).find((entry) => entry.workflowKey === key) : undefined;
  const orphaned = existing?.status === "failed" && existing.error === "The application restarted while this run was in progress." && !state.data?.rerun;
  if (existing && !orphaned) return resultOfRun(existing, step.name, failOnFailing);
  if (!target) return { status: "skipped", skip: "unavailable", detail: `There is no ${step.name} playbook in this project.` };
  if (!target.enabled) return { status: "skipped", skip: "unavailable", detail: `The ${target.name} playbook is switched off.` };
  const spend = checkSpend(loadPolicy(run.projectId).rules, run.projectId, target.budget.maxBudgetUsd, now);
  if (spend.outcome === "ask") return { status: "done", outcome: "failed", summary: `${step.name} did not run: ${spend.reason}` };
  const started = startPlaybookRun(
    target.id,
    { trigger: run.trigger.kind === "cron" ? "schedule" : "event", workflowKey: orphaned ? `${key}:rerun` : key, workflowContext: thread() || undefined, input: target.requiresInput ? run.subject.text ?? run.title : undefined },
    deps.playbook
  );
  if (!started.ok) {
    // A run of this playbook is already going: use it rather than paying for a second one.
    const active = listPlaybookRuns(target.id).find((entry) => !entry.owner && (entry.status === "queued" || entry.status === "running"));
    if (active) return resultOfRun(active, step.name, failOnFailing);
    return { status: "done", outcome: "failed", summary: `${step.name} could not be started (${started.reason}).` };
  }
  return { status: "waiting", ref: { playbookRunId: started.run.id }, detail: `${step.name} is queued.`, data: orphaned ? { rerun: true } : undefined };
};

/** Asks an owner playbook a question, with the thread as material. */
export const consult: StepHandler = async ({ run, step, deps, thread, remember }) => {
  const owner = playbookFor(run.projectId, step.params?.templateKey);
  if (!owner) return { status: "skipped", skip: "unavailable", detail: `There is no ${step.role} playbook in this project.` };
  if (step.params?.onlyWhen === "security" && !/secur|secret|credential|auth|breach|token|leak|vulnerab/i.test(`${run.title} ${run.subject.text ?? ""} ${thread()}`)) {
    return { status: "skipped", skip: "not_needed", detail: "Nothing suggests this is security related." };
  }
  const record = createOwnerRun({
    playbookId: owner.id,
    record: { kind: "consult", asker: { type: "system" }, question: `${step.params?.question ?? step.name}\n\n${run.subject.text ?? run.title}\n\n${thread()}`.slice(0, 4000) }
  });
  if (!record) return { status: "done", outcome: "failed", summary: `${owner.name} could not be consulted.` };
  remember({ ref: { playbookRunId: record.id } });
  const outcome = await executeOwnerRun(record.id, deps.owner);
  if (!outcome.ok || !outcome.answer) return { status: "done", outcome: "failed", summary: `${owner.name} did not answer.` };
  return {
    status: "done",
    outcome: "pass",
    summary: outcome.answer.answer,
    data: { confidence: outcome.answer.confidence },
    evidence: [{ label: `${owner.name} consult`, href: `/playbooks/${owner.id}?run=${record.id}` }]
  };
};

/** Combines its inputs: any failure, request for changes or escalation is passed on with every reason. */
export const join: StepHandler = ({ run, step }) => {
  const inputs = step.needs.map((need) => ({ name: run.steps.find((entry) => entry.id === need)!.name, state: run.states[need] }));
  const bad = (outcome: string) => inputs.filter((input) => input.state.status === "done" && input.state.outcome === outcome);
  for (const outcome of ["failed", "request_changes", "escalate"] as const) {
    const found = bad(outcome);
    if (found.length) {
      const reasons = [...bad("failed"), ...bad("request_changes"), ...bad("escalate")].flatMap((input) => (input.state.reasons ?? [input.state.detail ?? input.state.outcome!]).map((reason) => `${input.name}: ${reason}`));
      return { status: "done", outcome, summary: `${found.length} of ${inputs.length} did not pass.`, reasons };
    }
  }
  // A Quality Manager release review that never ran because something before it failed is not a pass.
  const unreviewed = step.needs.filter((need) => {
    const input = run.steps.find((entry) => entry.id === need)!;
    const state = run.states[need];
    return input.uses === "release_review" && input.params?.templateKey === QUALITY_MANAGER_TEMPLATE_KEY && state.status === "skipped" && (state.skip === "blocked" || state.skip === "cancelled");
  });
  if (unreviewed.length) return { status: "done", outcome: "escalate", summary: "The Quality Manager's release review did not run.", reasons: ["The Quality Manager's release review did not run."] };
  return { status: "done", outcome: "pass", summary: "Every input passed or was not needed." };
};

/** A question only a person can answer. Merge and deploy are done by a person or the operator, never by the app. */
export const ask: StepHandler = ({ run, step, state }) => {
  const topic = step.params?.topic === "deploy" ? "deploy" : "merge";
  if (state.ref?.decisionId) {
    const answer = getAttentionItem(state.ref.decisionId)?.decision?.answer;
    if (!answer) return { status: "waiting", awaitingPerson: true, detail: "Waiting for your answer." };
    return answer.optionId === "done"
      ? { status: "done", outcome: "pass", summary: answeredSentence(answer, topic === "merge" ? "merged the work" : "deployed it") }
      : { status: "done", outcome: "failed", summary: `The ${topic} was declined.` };
  }
  // Asked without a stored question: the step runs for the first time or anew, so an earlier answer is not about it.
  const { item } = requestDecisionAgain({
    projectId: run.projectId,
    dedupeKey: `workflow:${run.id}:${step.id}:${state.rounds}`,
    title: topic === "merge" ? `Merge the reviewed work: ${run.title}` : `Deploy the merged work: ${run.title}`,
    question:
      topic === "merge"
        ? "The release reviews passed. Please merge rf/integration into the main branch, then confirm here."
        : "Please have the operator deploy the main branch, then confirm here.",
    context: `The app cannot ${topic} by itself.\n\n${run.steps.map((entry) => `- ${entry.name}: ${run.states[entry.id].detail ?? run.states[entry.id].status}`).join("\n")}`,
    options: [
      { id: "done", label: topic === "merge" ? "Merged" : "Deployed", description: "I did it; continue." },
      { id: "stop", label: "Not now", description: "Stop this release." }
    ],
    ruleId: topic === "merge" ? "merge_to_default_branch" : "deploy",
    link: `/projects/${run.projectId}/workflows/${run.id}`,
    action: { type: "workflow_step", runId: run.id, stepId: step.id }
  });
  return { status: "waiting", awaitingPerson: true, ref: { decisionId: item.id }, detail: "Waiting for your answer." };
};

export const report: StepHandler = ({ run }) => {
  const done = run.steps.filter((step) => run.states[step.id].status === "done").length;
  const skipped = run.steps.filter((step) => run.states[step.id].status === "skipped").map((step) => step.name);
  return { status: "done", outcome: "pass", summary: `${done} step${done === 1 ? "" : "s"} done.${skipped.length ? ` Skipped: ${skipped.join(", ")}.` : ""}` };
};
