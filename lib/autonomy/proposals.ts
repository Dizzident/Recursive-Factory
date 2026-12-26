import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecisionAgain } from "@/lib/autonomy/decisions";
import { decideProposalApply, decideTaskDispatch, proposalRaisesSpend } from "@/lib/autonomy/policy";
import { autopilotActorUserId, listAutopilotProjectIds, loadPolicy } from "@/lib/autonomy/policy-store";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getPlaybook, listPlaybookProposals } from "@/lib/mock-db";
import { describeChange } from "@/lib/playbooks/proposals";
import { approveProposalAndSchedule } from "@/lib/playbooks/service";
import type { PlaybookProposal } from "@/lib/types";

const logger = getLogger("autonomy.proposals");

export type ProposalOutcome = "applied" | "asked" | "skipped";

/**
 * Routes one pending playbook proposal through the playbook_proposal_apply rule: apply it above the grade threshold
 * (never when it raises spend), otherwise raise a decision. Both are audited.
 */
export function routeProposal(proposal: PlaybookProposal): ProposalOutcome {
  const playbook = getPlaybook(proposal.playbookId);
  if (!playbook || proposal.status !== "pending") {
    return "skipped";
  }
  const rules = loadPolicy(proposal.projectId).rules;
  const raisesSpend = proposalRaisesSpend(proposal.change, {
    budgetMaxUsd: playbook.budget.maxBudgetUsd,
    maxTurns: playbook.budget.maxTurns,
    timeoutMinutes: playbook.budget.timeoutMinutes,
    trigger: playbook.trigger
  });
  // A proposal travels as a playbook_update task: the task_dispatch rule for that type and the proposal rule must both allow it.
  const dispatchGate = decideTaskDispatch(rules, { type: "playbook_update", priority: proposal.grade.priority });
  const proposalGate = decideProposalApply(rules, { priority: proposal.grade.priority, raisesSpend });
  const gate = proposalGate.outcome === "ask" ? proposalGate : dispatchGate.outcome === "ask" ? dispatchGate : proposalGate;
  const summary = `${playbook.name}: ${describeChange(proposal.change)}`;

  if (gate.outcome === "auto") {
    const actor = autopilotActorUserId(proposal.projectId);
    if (actor) {
      const result = approveProposalAndSchedule(proposal.id, actor, "automatic");
      recordAutopilotEvent({
        projectId: proposal.projectId,
        ruleId: gate.ruleId,
        kind: "automatic",
        summary: `Applied playbook improvement: ${summary}`,
        outcome: result.ok ? `Applied as version ${result.proposal.appliedVersion} (grade ${proposal.grade.priority}).` : `Not applied: ${result.error}`,
        refs: { proposalId: proposal.id, playbookId: playbook.id }
      });
      return result.ok ? "applied" : "skipped";
    }
  }
  // Still pending after an approval means the change could not be applied then.
  requestDecisionAgain({
    projectId: proposal.projectId,
    dedupeKey: `proposal:${proposal.id}`,
    title: `Playbook improvement: ${playbook.name}`,
    question: "The reviewer suggests improving a playbook. Should the app apply this change?",
    context: `${gate.reason}\n\nChange: ${describeChange(proposal.change)}\nWhy: ${proposal.rationale}\nGrade: ${proposal.grade.priority}/100 (impact ${proposal.grade.impact}, evidence ${proposal.grade.evidence}, risk ${proposal.grade.risk}, effort ${proposal.grade.effort}).\n\nApproving applies it as a new version you can restore later.`,
    options: [
      { id: "approve", label: "Apply it", description: "Save the change as a new playbook version." },
      { id: "reject", label: "Reject", description: "Do not apply it; the reviewer will see your note.", needsText: true }
    ],
    ruleId: gate.ruleId,
    link: `/playbooks/${playbook.id}`,
    action: { type: "apply_proposal", proposalId: proposal.id }
  }, { mayBeInProgress: true });
  return "asked";
}

/** Routes every pending proposal of every project. */
export function routePendingProposals(): Record<string, ProposalOutcome> {
  const outcomes: Record<string, ProposalOutcome> = {};
  for (const projectId of listAutopilotProjectIds()) {
    for (const proposal of listPlaybookProposals({ projectId, status: "pending" })) {
      try {
        outcomes[proposal.id] = routeProposal(proposal);
      } catch (error) {
        logger.error("proposal routing failed", { projectId, proposalId: proposal.id, error: serializeError(error) });
      }
    }
  }
  return outcomes;
}
