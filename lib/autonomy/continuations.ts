import { applyPolicyChange, isPolicyPreset } from "@/lib/autonomy/policy-store";
import { PART_STAYS_OUT, yesEndsNoes } from "@/lib/must-ask/main-door";
import { keepForPerson, settleAgentQuestion, settleOtherQuestions, settleShown } from "@/lib/autonomy/carried-escalations";
import { ACCEPTED_OUTCOME, answererKind, NOTE_SENT_OUTCOME } from "@/lib/autonomy/who-accepted";
import { isQuestionKey } from "@/lib/autonomy/decision-keys";
import { reopenQuestion } from "@/lib/autonomy/decisions";
import type { Answerer } from "@/lib/autonomy/decisions";
import { allowSessionOverBudget, clearFailures } from "@/lib/autonomy/guards";
import { allowOverBudget, declineTasks, dispatchApprovedTasks, holdTasksForBudget, onSessionFailed, releaseRejectedSession, releaseWaitingPlan, startOrQueueSession } from "@/lib/autonomy/dispatcher";
import { isRestarting, RESTART_MESSAGE, restartSession } from "@/lib/autonomy/recovery";
import { policyVersion } from "@/lib/autonomy/start-approval";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { denyFromDecision } from "@/lib/claude/permission-requests";
import { hasHostOwnedRuntimeForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import {
  getImprovementTask,
  getPlaybookProposal,
  getSessionById,
  improvementTaskProjectId,
  patchImprovementTask,
  patchSession,
  recordSessionEnd,
  updateImprovementTaskStatus
} from "@/lib/mock-db";
import { approveProposalAndSchedule, rejectProposal } from "@/lib/playbooks/service";
import { runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { handBackBranch } from "@/lib/integration-handback";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { recordSecurityChanges } from "@/lib/playbooks/owner-review";
import { transitionSession } from "@/lib/session-lifecycle";
import { STOP_ALREADY_FAILED_OUTCOME, STOP_CLOSED_OUTCOME, STOP_COMPLETED_OUTCOME, STOPPED_OUTCOME } from "@/lib/session-status";
import { sharedCheckoutPath } from "@/lib/session-workspace";
import { emitWorkflowSignal } from "@/lib/workflows/signals";
import { applyApprovedWorkflowChange } from "@/lib/workflows/editing";
import type { ActorKind, AttentionItem, DecisionAction, DecisionOption, PolicyOverrides, Session } from "@/lib/types";

const logger = getLogger("autonomy.continuations");

/** The answer changed nothing: the decision panel's action shows a warning instead of thanks. */
export const RELEASE_UNCHANGED_OUTCOME = "Nothing was changed, because the situation is different now. The plan is still as it was.";

/**
 * What answering a decision does. Each branch returns a one-line, plain-language outcome that is stored with the answer
 * and shown in the audit list. Branches never run an agent's side effect twice: answerDecision only calls this for the
 * first answer.
 */
export async function runDecisionContinuation(
  item: AttentionItem,
  option: DecisionOption,
  text: string | undefined,
  user: Answerer,
  /** Tests read a real repository. */
  deps: { gitMode?: GitRuntimeMode } = {}
): Promise<string> {
  const action = item.decision!.action;
  switch (action.type) {
    case "approve_plan": {
      if (option.id !== "approve") {
        if (!releaseRejectedSession(action.sessionId, user.id)) {
          return "The session is no longer waiting for this plan; nothing to do.";
        }
        recordSessionEnd(action.sessionId, "rejected");
        return "Plan rejected; the session is closed and the tasks went back in the queue.";
      }
      const status = getSessionById(action.sessionId)?.status;
      if (status !== "approved" && status !== "executing") {
        return "The session is no longer waiting for this plan; nothing to do.";
      }
      const outcome = await startOrQueueSession(action.sessionId);
      return outcome === "started" ? "Plan approved; the agent started in the background." : outcome === "waiting" ? "Plan approved; it starts when the project's checkout is free." : "Plan approved, but the agent could not start yet. The autopilot will retry.";
    }
    case "release_plan": {
      if (option.id !== "release") {
        return "Kept waiting; the plan stays as it was.";
      }
      if (getSessionById(action.sessionId)?.projectId !== item.projectId || !(await releaseWaitingPlan(item.projectId, action.sessionId, user.id))) {
        return RELEASE_UNCHANGED_OUTCOME;
      }
      emitWorkflowSignal({ kind: "session_changed", projectId: item.projectId, sessionId: action.sessionId });
      return "The plan made way; it is closed and its tasks went back in the queue.";
    }
    case "accept_work": {
      const session = getSessionById(action.sessionId);
      if (!session || session.status !== "executing") {
        return (option.id !== "accept" && option.id !== "keep_going" && endedStopOutcome(session)) || "The session is no longer executing; nothing to do.";
      }
      if (option.id === "accept") {
        // Before the transition, which queues the integration that reads it.
        const by = answererKind(item.decision!.answer);
        const personLeft = settleShown(item, true);
        settleOtherQuestions(item, action.sessionId);
        const notes: string[] = [];
        const branchUnmoved = markAccepted(session, action.reviewedCommit, by, deps.gitMode, item.decision!.answer?.answeredAt, notes);
        transitionSession(action.sessionId, "completed", { actorUserId: user.id, decisionId: item.id });
        // The key finished-work gave the question of the session's latest turn.
        const latestTurn = isQuestionKey(item.decision!.dedupeKey, `accept:${session.id}:${session.agentTurn?.endedAt}`);
        recordAcceptedSecurityChange(session, action, { branchUnmoved, latestTurn, answeredByKind: by }, deps.gitMode);
        return `${ACCEPTED_OUTCOME}; the session is completed and its branch was published for review.${personLeft ? " Something in it needs a person, so it is not combined before one has answered." : ""}${notes.map((note) => ` ${note}`).join("")}`;
      }
      if (option.id === "keep_going") {
        // Sent back: what was approved no longer stands.
        patchSession(action.sessionId, { reviewRecord: undefined });
        return tellAgent(item, `accept:${action.sessionId}`, action.sessionId, text, `${NOTE_SENT_OUTCOME} to the agent.`, () => {
          settleShown(item);
          settleOtherQuestions(item, action.sessionId);
        });
      }
      settleShown(item);
      return stopSession(action.sessionId);
    }
    case "integration_review": {
      const { answerIntegrationReview } = await import("@/lib/integration");
      // A no holds for the commit the question stored, carried out or kept until it can be (lib/must-ask/held-noes.ts).
      return (await answerIntegrationReview(action.sessionId, action.tree, option.id, { mode: deps.gitMode }, item, { decisionId: item.id, ...(action.commit ? { commit: action.commit } : {}) })).said;
    }
    case "agent_question": {
      if (option.id === "answer") {
        return tellAgent(item, `agent_question:${action.sessionId}`, action.sessionId, text, "Your answer was sent to the agent.", () => settleAgentQuestion(item));
      }
      settleAgentQuestion(item);
      return stopSession(action.sessionId);
    }
    case "resume_session": {
      if (item.decision!.ruleId === "spend") {
        return answerResumeSpend(action.sessionId, option.id);
      }
      if (option.id === "retry") {
        clearFailures("resume", action.sessionId);
        const started = await startAgentInBackground({ sessionId: action.sessionId, message: RESTART_MESSAGE });
        return started.ok ? "The agent was resumed." : `Could not resume the agent: ${started.reason}`;
      }
      return stopSession(action.sessionId);
    }
    case "dispatch_tasks": {
      const overBudget = item.decision!.ruleId === "spend";
      if (option.id !== "approve") {
        if (overBudget) {
          const until = holdTasksForBudget(item.projectId, action.taskIds);
          return `Not now: the tasks stay in the queue until the budget window resets (${until.slice(0, 10)} UTC).`;
        }
        declineTasks(action.taskIds);
        return "Declined; the app will not ask about these tasks again.";
      }
      if (overBudget) {
        allowOverBudget(action.taskIds);
      }
      const tryAgain = action.taskIds.length === 1 && isQuestionKey(item.decision!.dedupeKey, `escalate:task:${action.taskIds[0]}`);
      const answer = { texts: item.decision!.taskTexts, by: item.decision!.answer?.answeredByKind, policy: policyVersion(item.projectId) };
      const result = await dispatchApprovedTasks(action.taskIds, {}, { ...answer, tryAgain });
      return result.status === "dispatched"
        ? `Work planned as session ${result.sessionId}.`
        : result.status === "failed"
          ? `Could not start: ${result.reason}`
          : result.status === "asked"
            ? result.code === "spend_limit"
              ? "Not started yet: it would go over your Claude budget, so a budget question is open."
              : "Not started yet: another question about it is open."
            : result.status === "waiting"
              ? `Not started: ${result.reason}.`
              : "The tasks are no longer queued.";
    }
    case "close_task": {
      const task = getImprovementTask(action.taskId);
      const fix = getImprovementTask(action.fixedByTaskId);
      if (
        !task ||
        !fix ||
        (option.id === "close" && fix.status !== "deployed") ||
        improvementTaskProjectId(task) !== item.projectId ||
        improvementTaskProjectId(fix) !== item.projectId ||
        task.status !== "queued" ||
        task.dispatchSessionId ||
        task.suspectedFixedByTaskId !== fix.id
      ) {
        return "The task is no longer waiting for this answer; nothing to do.";
      }
      if (option.id === "close") {
        updateImprovementTaskStatus(task.id, "rejected");
        patchImprovementTask(task.id, { closedAsFixedByTaskId: fix.id });
        return `Closed ${task.id} as already fixed by ${fix.id}.`;
      }
      patchImprovementTask(task.id, { suspectedFixedByTaskId: undefined, triageKept: true });
      return `Kept ${task.id} in the queue.`;
    }
    case "apply_proposal": {
      if (!getPlaybookProposal(action.proposalId)) {
        return "The proposal no longer exists.";
      }
      const result =
        option.id === "approve"
          ? approveProposalAndSchedule(action.proposalId, user.id, "answered")
          : rejectProposal(action.proposalId, user.id, text || "Rejected from a decision request.");
      return result.ok ? (option.id === "approve" ? "Applied as a new playbook version." : "Rejected; the reviewer will see the reason.") : result.error;
    }
    case "policy_change": {
      if (option.id !== "approve") {
        return "Change declined; the policy stays as it was.";
      }
      const patch = action.patch as { preset?: unknown; overrides?: PolicyOverrides };
      if (!isPolicyPreset(patch.preset)) {
        return "The requested change was not valid and was not applied.";
      }
      applyPolicyChange(item.projectId, { preset: patch.preset, overrides: patch.overrides ?? {} }, user.id);
      return "Policy changed.";
    }
    case "owners_review_dispute": {
      const { answerOwnersReviewDispute } = await import("@/lib/workflows/owners-review/apply");
      return answerOwnersReviewDispute(action.runId, item.projectId, option.id === "apply", item.decision!.answer);
    }
    case "workflow_step": {
      // The step reads the answer from the decision. The "decision_answered" event advances the run in the background,
      // so answering never waits for the steps that follow.
      return "Answered; the workflow run carries on.";
    }
    case "workflow_change": {
      if (option.id !== "approve") {
        return "Change declined; the workflow stays as it was.";
      }
      return applyApprovedWorkflowChange(item.projectId, action.workflowId, action.patch, user.id, action.version);
    }
    case "tool_permission":
      return option.id === "deny" ? denyFromDecision(action) : "Only Deny can be answered here; nothing was sent.";
    case "record_only":
      if (action.topic === "main_door") {
        const [{ answerMainDoor }, { answerIntegrationReview, scheduleIntegration }] = await Promise.all([import("@/lib/must-ask/main-door"), import("@/lib/integration")]);
        return answerMainDoor(item, option.id, scheduleIntegration, (sessionId, tree, choice, about) => answerIntegrationReview(sessionId, tree, choice, { mode: deps.gitMode }, undefined, about), { mode: deps.gitMode });
      }
      if (action.topic === "publish") {
        const { answerPublish } = await import("@/lib/autonomy/publish-check");
        return answerPublish(action.sessionId, option.id, user.id, action.commit);
      }
      if (action.topic === "refused_undo") {
        const [{ answerRefusedUndo, LATER }, { scheduleIntegration }] = await Promise.all([import("@/lib/must-ask/main-door"), import("@/lib/integration")]);
        const said = answerRefusedUndo(item, option.id, deps.gitMode);
        // The next run carries the answer out; it is asked for now, as for the day's question, not left to the scan.
        if (option.id !== LATER) scheduleIntegration(item.projectId);
        return said;
      }
      if (item.decision!.ruleId === "must_ask:access") return option.id === "allow" ? "Allowed; the next update may go ahead." : "Not allowed; updates stay stopped until the setting is taken back.";
      return `Noted. The app does not ${action.topic === "merge" ? "merge" : "deploy"} yet, so nothing else happened.`;
  }
}

/**
 * Sends an answer to the agent, after what it leaves for a person was kept. When it does not arrive nothing sends it later, and the turn it is about is never looked
 * at again, so the question is opened once more, while the session still waits after that same turn.
 */
async function tellAgent(item: AttentionItem, key: string, sessionId: string, text: string | undefined, sent: string, onSent?: () => void): Promise<string> {
  const askAgain = (): boolean => {
    const session = getSessionById(sessionId);
    const base = `${key}:${session?.agentTurn?.endedAt}`;
    if (session?.status !== "executing" || !isQuestionKey(item.decision!.dedupeKey, base)) return false;
    reopenQuestion(item, base);
    return true;
  };
  keepForPerson(item);
  let started: Awaited<ReturnType<typeof startAgentInBackground>>;
  try {
    started = await startAgentInBackground({ sessionId, message: text });
  } catch (error) {
    askAgain();
    throw error;
  }
  if (started.ok) {
    onSent?.();
    return sent;
  }
  return `Could not reach the agent: ${started.reason}${askAgain() ? " The question is open again; your text was not kept in it." : ""}`;
}

/**
 * The finished work was accepted: recorded only while the session's branch is still at the commit the decision was
 * raised for, so work added since is reviewed again at integration. Only a person's yes is recorded as one, and only it
 * lifts what waits for one (`reacceptanceRequired`); the operator's is kept apart, and any other account's is not kept.
 * Returns whether the branch is still there; false when that cannot be told.
 */
function markAccepted(session: Session, reviewedCommit: string | undefined, by: ActorKind, mode?: GitRuntimeMode, answeredAt?: string, notes: string[] = []): boolean {
  if (!reviewedCommit) return false;
  try {
    const tip = runGit({ mode, projectId: session.projectId, cwd: sharedCheckoutPath(session.projectId), args: ["--no-replace-objects", "rev-parse", "--verify", `refs/heads/${handBackBranch(session)}^{commit}`] });
    if (!tip.ok || tip.value.stdout.trim() !== reviewedCommit) return false;
  } catch (error) {
    logger.warn("could not read the accepted session's branch", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    return false;
  }
  const record = session.reviewRecord;
  if (record && record.commit === reviewedCommit && by === "operator") {
    patchSession(session.id, { reviewRecord: { ...record, operatorAccepted: true } });
  } else if (record && record.commit === reviewedCommit && by === "person") {
    const state = session.integrationState;
    // A no given after this yes, by the time each was answered, stays: with it the work stays kept out (decision 0066).
    const noAt: unknown = typeof state?.personNo === "string" ? state.personNo : state?.personNo?.at;
    const newerNo = typeof noAt === "string" && Date.parse(noAt) > Date.parse(answeredAt ?? "");
    patchSession(session.id, {
      reviewRecord: { ...record, personAccepted: true },
      ...(state?.reacceptanceRequired && !newerNo ? { integrationState: { ...state, reacceptanceRequired: undefined, personNo: undefined } } : {})
    });
    // A person's yes to the session's work ends its noes older than the yes, at that commit or one it contains (rule 3,
    // lib/must-ask/held-noes.ts).
    const ended = yesEndsNoes(session.projectId, session.id, reviewedCommit, answeredAt, mode);
    if (ended.some((refusal) => refusal.undoneBy)) notes.push(PART_STAYS_OUT);
  }
  return true;
}

/** Queues the security change-log record for work a person accepted. A failure never undoes the acceptance. */
function recordAcceptedSecurityChange(
  session: Session,
  action: Extract<DecisionAction, { type: "accept_work" }>,
  state: { branchUnmoved: boolean; latestTurn: boolean; answeredByKind?: ActorKind },
  gitMode?: GitRuntimeMode
): void {
  try {
    if (!action.securityReview?.length || !action.reviewedCommit) return;
    recordSecurityChanges(session.id, action.securityReview, {
      gitMode,
      personAccepted: { date: new Date().toISOString().slice(0, 10), commit: action.reviewedCommit, ...state }
    });
  } catch (error) {
    logger.error("could not record the security change of accepted work", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
  }
}

/** The answer to "resuming would go over the budget". Anything but "Allow it" or "Stop" leaves the session paused. */
async function answerResumeSpend(sessionId: string, optionId: string): Promise<string> {
  const session = getSessionById(sessionId);
  if (!session || session.status !== "executing") {
    return (optionId === "stop" && endedStopOutcome(session)) || "The session is no longer executing; nothing to do.";
  }
  if (optionId === "stop") {
    return stopSession(sessionId);
  }
  if (optionId !== "retry") {
    return "Not now: the work stays paused. The app asks again on a later day, or resumes it once it fits the budget.";
  }
  if (isRestarting(sessionId) || hasLiveRuntimeForAppSession(sessionId) || hasHostOwnedRuntimeForAppSession(sessionId)) {
    return "The agent is already running; nothing to do.";
  }
  allowSessionOverBudget(sessionId);
  const started = await restartSession(session, { overBudget: true });
  return started.ok ? "The agent was resumed." : `Could not resume the agent: ${started.reason}`;
}

/** The answer to a Stop that finds the session already ended, so nothing is written. Closed is checked first. */
function endedStopOutcome(session: Session | undefined): string | undefined {
  if (session?.closedReason) return STOP_CLOSED_OUTCOME;
  return session?.status === "failed" ? STOP_ALREADY_FAILED_OUTCOME : undefined;
}

function stopSession(sessionId: string): string {
  const session = getSessionById(sessionId);
  // A question left over from before the session completed: no write, and its tasks are not given back.
  if (session?.status === "completed") return STOP_COMPLETED_OUTCOME;
  const ended = endedStopOutcome(session);
  transitionSession(sessionId, "failed", { errorSummary: "Stopped from a decision request.", endReason: "stopped" });
  onSessionFailed(sessionId);
  return ended ?? STOPPED_OUTCOME;
}
