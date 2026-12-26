/** Change delivery steps: adapters over the dispatcher, finished-work, owner-review and integration services. */
import { askForPlanApproval, gatePlanWithoutReview, planBatch, planIsOversized, planSentBackTasksAlone, splitOversizedPlan, replanAfterOwnerReview, reviewBatchPlan, startApprovedBatch, startOrQueueSession } from "@/lib/autonomy/dispatcher";
import type { PlanReviewPhase } from "@/lib/autonomy/dispatcher";
import { checkFinishedTurn, concludeFinishedTurn, defaultCheckoutRunner, hasMovedOn, isReviewable } from "@/lib/autonomy/finished-work";
import { integrationEnabled } from "@/lib/integration";
import { getAttentionItem, getSessionById, listPlaybooks } from "@/lib/mock-db";
import { CLOSED_SENTENCES } from "@/lib/session-status";
import { isSlotReserved } from "@/lib/parallel/capacity";
import { QUALITY_MANAGER_TEMPLATE_KEY, UX_DESIGNER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { combineOwnerDecisions, hasOwners, ownerMatches, readSessionChange, settleWeakeningByOwners, withIntegrationRequests } from "@/lib/playbooks/owner-review";
import { REVIEW_METHOD, reviewUnlessUnchanged } from "@/lib/playbooks/review-reuse";
import type { ChangeSet, OwnerDecisionSummary, OwnerGateResult, PreviousRound } from "@/lib/playbooks/owner-review";
import { claimPlanning, releasePlanningClaims } from "@/lib/workflows/planning-claims";
import { getRun, updateRun } from "@/lib/workflows/store";
import { listThread } from "@/lib/workflows/thread";
import { ancestorsOf } from "@/lib/workflows/validate";
import type { DeliveryBag } from "@/lib/workflows/delivery";
import type { StepContext, StepHandler, StepResult } from "@/lib/workflows/engine";
import type { StepDefinition, StepState, ThreadMessage } from "@/lib/workflows/types";
import type { JudgedChange, Session } from "@/lib/types";

/** An unexpected error fails the step and is rethrown to whoever called into the pipeline. */
function guarded(handler: (context: StepContext, bag: DeliveryBag) => StepResult | Promise<StepResult>): StepHandler {
  return async (context) => {
    const bag = context.bag as DeliveryBag;
    try {
      return await handler(context, bag);
    } catch (error) {
      bag.error = error;
      return { status: "done", outcome: "failed", summary: `${context.step.name} could not run.` };
    }
  };
}

const waiting = (context: StepContext): StepResult => ({
  status: "waiting",
  awaitingPerson: context.state.ref?.decisionId ? getAttentionItem(context.state.ref.decisionId)?.status === "open" : false,
  detail: context.state.detail
});

/** What a step says about a session that ended: a closed plan says why, in the sentence the session page shows. */
const endedSummary = (session: Session | undefined, otherwise: string) => (session?.closedReason ? CLOSED_SENTENCES[session.closedReason] : otherwise);

const sessionEvidence = (projectId: string, sessionId: string) => [{ label: `Session ${sessionId}`, href: `/projects/${projectId}/sessions/${sessionId}` }];

/**
 * Whether the run's session was closed: its tasks are back in the queue, so the run is no longer planning them, even
 * while its owners' review is still going.
 */
function planWasClosed(runId: string): boolean {
  const sessionId = getRun(runId)?.subject.sessionId;
  return Boolean(sessionId) && getSessionById(sessionId!)?.status === "failed";
}

export const plan = guarded(async ({ run, deps }, bag) => {
  if (run.subject.sessionId) return { status: "done", outcome: "pass", summary: "The plan exists already." };
  // Only the dispatcher may plan: it holds the gates and the capacity reservation, and chose and marked the tasks under
  // the project lock (the planning itself may run after the lock is let go).
  if (!bag.launch) return { status: "done", outcome: "failed", summary: "Planning was interrupted; the tasks are still queued." };
  // Another live run is planning some of these tasks: that is overlap, not a failed plan, so nothing is counted.
  const taskIds = bag.launch.tasks.map((task) => task.id);
  let holder = claimPlanning(run.projectId, taskIds, run.id);
  while (holder && planWasClosed(holder)) {
    releasePlanningClaims(holder);
    holder = claimPlanning(run.projectId, taskIds, run.id);
  }
  if (holder) {
    const reason = `These tasks are already being planned by workflow run ${holder}.`;
    bag.launchResult = { status: "waiting", reason, code: "held" };
    return { status: "skipped", detail: reason, endRun: true };
  }
  const planned = await planBatch(run.projectId, bag.launch.tasks, deps.dispatch, bag.launch.hooks);
  if (!planned.ok) {
    bag.launchResult = planned.result;
    // Held since the batch was chosen: no plan was tried, so none failed.
    if (planned.result.heldBack) return { status: "skipped", detail: planned.reason, endRun: true };
    return { status: "done", outcome: "failed", summary: planned.reason };
  }
  updateRun(run.id, (fresh) => void (fresh.subject.sessionId = planned.session.id));
  return {
    status: "done",
    outcome: "pass",
    summary: planned.facts.planText.slice(0, 2000),
    ref: { sessionId: planned.session.id },
    data: { facts: planned.facts },
    evidence: sessionEvidence(run.projectId, planned.session.id)
  };
});

export const planReview = guarded(async (context, bag) => {
  const { run, deps } = context;
  const facts = run.states.plan.data?.facts as PlanReviewPhase["facts"] | undefined;
  if (!run.subject.sessionId || !facts) return { status: "skipped", detail: "There is no plan from the autopilot to review.", silent: true };
  const review = await reviewBatchPlan(run.projectId, run.subject.sessionId, facts, { ...deps.dispatch, owner: deps.owner });
  const data = { review: { gate: review.gate, ownerNote: review.ownerNote, facts: review.facts, replan: review.replan, concerns: review.concerns }, runIds: review.decisions.flatMap((decision) => (decision.runId ? [decision.runId] : [])) };
  if (!review.decisions.length) return { status: "skipped", detail: "No owner review was needed for this plan.", data };
  return {
    status: "done",
    outcome: "pass",
    summary: review.decisions.map((decision) => `${decision.ownerName} ${decision.decision.replace("_", " ")}: ${decision.summary}`).join("\n"),
    reasons: review.decisions.flatMap((decision) => decision.reasons ?? []),
    data
  };
});

export const approval = guarded(async (context, bag) => {
  const { run, state, deps } = context;
  const sessionId = run.subject.sessionId;
  const session = sessionId ? getSessionById(sessionId) : undefined;
  if (!sessionId || !session || session.status === "failed") return { status: "done", outcome: "failed", summary: endedSummary(session, "The plan was not approved; the session is closed.") };
  if (state.ref?.decisionId) {
    const decision = getAttentionItem(state.ref.decisionId);
    if (decision?.decision?.answer?.optionId === "approve" || session.status !== "approved") {
      return { status: "done", outcome: "pass", summary: decision?.decision?.answer?.answeredByKind === "person" ? "A person approved the plan." : "The plan was approved." };
    }
    return waiting(context);
  }
  let review = run.states.plan_review?.data?.review as Pick<PlanReviewPhase, "gate" | "ownerNote" | "facts" | "replan" | "concerns"> | undefined;
  if (!review) {
    // The review step was removed from this workflow (a person's decision): the gate alone applies.
    const facts = run.states.plan.data?.facts as PlanReviewPhase["facts"];
    review = { gate: await gatePlanWithoutReview(sessionId, facts, deps.dispatch), ownerNote: "", facts };
  }
  if (review.replan?.length) {
    if (planIsOversized(review.facts) || review.facts.revisionStoppedAtCap) planSentBackTasksAlone(sessionId, review);
    replanAfterOwnerReview(sessionId, review.replan);
    bag.launchResult = { status: "waiting", reason: "The owners sent the plan back; the tasks are planned again later with their notes.", code: "held" };
    return { status: "done", outcome: "failed", summary: "The owners still asked for changes after the revisions; the tasks are planned again later with their notes.", reasons: review.replan };
  }
  if (splitOversizedPlan(sessionId, review)) {
    // The run ends here; the tasks are queued again and each gets a run of its own.
    bag.launchResult = { status: "waiting", reason: "The plan was too large, so its tasks are queued again to be planned separately.", code: "held" };
    return { status: "done", outcome: "failed", summary: CLOSED_SENTENCES.split };
  }
  if (review.gate.outcome === "ask") {
    const asked = askForPlanApproval(sessionId, review);
    bag.launchResult = asked.result;
    return { status: "waiting", awaitingPerson: true, ref: { decisionId: asked.decisionId }, detail: "Waiting for the plan to be approved." };
  }
  return { status: "done", outcome: "pass", summary: review.gate.reason, data: { ruleId: review.gate.ruleId } };
});

export const develop = guarded(async ({ run, deps }, bag) => {
  const sessionId = run.subject.sessionId;
  const session = sessionId ? getSessionById(sessionId) : undefined;
  if (!sessionId || !session || session.status === "failed") return { status: "done", outcome: "failed", summary: endedSummary(session, "The developer session failed.") };
  if (session.status === "completed") return { status: "done", outcome: "pass", summary: "The session is completed." };
  if (session.status === "approved") {
    if (bag.launch) {
      bag.launchResult = await startApprovedBatch(sessionId, (run.states.approval.data?.ruleId as string | undefined) ?? "plan_approval", deps.dispatch);
    } else if (!session.autoStart && !isSlotReserved(sessionId)) {
      // Approved but never started (interrupted in between): start it, or queue it for a free slot.
      await startOrQueueSession(sessionId, deps.dispatch);
    }
  }
  return { status: "waiting", ref: { sessionId }, detail: getSessionById(sessionId)?.waitReason ?? "The developer is working." };
});

export const checks = guarded(async (context, bag) => {
  const { run, deps } = context;
  const sessionId = run.subject.sessionId!;
  const session = getSessionById(sessionId);
  if (!session || session.status === "failed") return { status: "done", outcome: "failed", summary: endedSummary(session, "The work was stopped.") };
  if (!bag.turn) {
    return session.status === "completed" ? { status: "skipped", detail: "The work was already accepted." } : waiting(context);
  }
  const checked = await checkFinishedTurn(sessionId, bag.turn, deps.finishedWork);
  const data = { turn: bag.turn.endedAt };
  if (!checked.proceed) {
    const result = checked.result;
    bag.turnResult = result;
    if (result.action === "skipped") {
      const ended = getSessionById(sessionId);
      bag.turn = undefined;
      if (ended?.status === "executing") return { status: "waiting", detail: "The session went on; its next turn is checked." };
      return ended?.status === "completed" ? { status: "skipped", detail: "The work was already accepted.", data } : { status: "done", outcome: "failed", summary: endedSummary(ended, "The work was stopped."), data };
    }
    if (result.action === "integration_update_requested") {
      bag.turn = undefined;
      return { status: "done", outcome: "request_changes", summary: "The branch does not contain the integration branch yet.", reasons: ["Merge rf/integration into the branch."], data };
    }
    return { status: "waiting", awaitingPerson: true, ref: result.action === "asked" ? { decisionId: result.decisionId } : undefined, detail: "Waiting for your answer.", data };
  }
  const { inspection } = checked;
  bag.inspection = inspection;
  const result = (name: "typecheck" | "tests" | "lint") => (inspection.timedOut?.includes(name) ? "timed out" : (inspection[name] ?? "skipped"));
  return {
    status: "done",
    outcome: "pass",
    summary: `${inspection.commitsUnknown ? "an unknown number of" : inspection.commitsAhead} commit(s) on ${inspection.branch || "(unknown)"}; ${inspection.clean ? "clean" : "unsaved changes"}; type check ${result("typecheck")}; tests ${result("tests")}; lint ${result("lint")}.`,
    data
  };
});

/** Owners with a review step of their own that "*others" covers instead where a run lacks a usable one. */
const OWN_STEP_KEYS = [UX_DESIGNER_TEMPLATE_KEY, QUALITY_MANAGER_TEMPLATE_KEY] as const;

const isReviewOf = (step: StepDefinition, templateKey: string) => step.uses === "delivery.owner_review" && step.params?.templateKey === templateKey;

/**
 * Whether the run has a review of this owner's own: one that runs after the checks and is a direct input (`needs`) of
 * every acceptance step. Anything else (an old saved copy, a removed or rewired step) leaves the owner to "*others".
 */
function hasOwnReviewStep(steps: readonly StepDefinition[], templateKey: string): boolean {
  const acceptances = steps.filter((step) => step.uses === "delivery.acceptance");
  const checks = steps.filter((step) => step.uses === "delivery.checks").map((step) => step.id);
  return (
    acceptances.length > 0 &&
    steps.some((review) => isReviewOf(review, templateKey) && acceptances.every((acceptance) => acceptance.needs.includes(review.id)) && checks.some((id) => ancestorsOf(steps, review.id).has(id)))
  );
}

/** Which owners a review step stands for: one named role, or every other owner of the changed files. */
function selects(templateKey: string | undefined, ownerKey: string | undefined, reviewedByOwnStep: ReadonlySet<string> = new Set()): boolean {
  if (templateKey !== "*others") return ownerKey === templateKey;
  return ownerKey !== "architect-owner" && ownerKey !== "security-owner" && !(ownerKey && reviewedByOwnStep.has(ownerKey));
}

/**
 * The last time a review sent the work back, from the run's thread, and the developer's answer to it. The checks step's
 * own hand-back (merge the integration branch) is not a review.
 */
export function previousRound(steps: readonly StepDefinition[], thread: readonly ThreadMessage[]): PreviousRound | undefined {
  const reviews = new Set(steps.filter((step) => step.uses === "delivery.acceptance" || step.uses === "delivery.owner_review").map((step) => step.id));
  let at = thread.length - 1;
  while (at >= 0 && !(thread[at].kind === "handback" && reviews.has(thread[at].stepId ?? ""))) at -= 1;
  if (at < 0) return undefined;
  const answers = thread.slice(at + 1).filter((message) => message.kind === "step" && message.stepId === "develop" && message.role.startsWith("developer ("));
  return {
    requests: thread[at].reasons?.join("\n") || thread[at].summary,
    replies: [...new Set([answers[0], answers.at(-1)])].flatMap((message) => (message ? [message.summary] : []))
  };
}

export const ownerReview = guarded(async (context, bag) => {
  const { run, step, deps } = context;
  const sessionId = run.subject.sessionId!;
  const session = getSessionById(sessionId);
  if (!bag.turn) {
    return session?.status === "completed" ? { status: "skipped", detail: "The work was already accepted." } : waiting(context);
  }
  // A person's answer to an earlier question, or a new message, came while the work was checked.
  if (hasMovedOn(sessionId, bag.turn)) return { status: "skipped", detail: "The session went on or ended meanwhile.", silent: true };
  if (!bag.inspection || !isReviewable(bag.inspection)) return { status: "skipped", detail: "The work did not pass its checks, so there is nothing to review yet.", silent: true };
  if (!hasOwners(run.projectId)) return { status: "skipped", skip: "unavailable", detail: "This project has no owner playbooks.", silent: true };
  const runner = deps.finishedWork?.runner ?? defaultCheckoutRunner;
  bag.change ??= (deps.finishedWork?.owner?.change ?? ((id: string) => readSessionChange(id, runner, deps.finishedWork?.gitMode)))(sessionId).catch(() => undefined);
  const change: ChangeSet | undefined = await bag.change;
  if (!change) return { status: "done", outcome: "escalate", summary: "The app could not read what this work changed.", data: { unreadable: true, method: REVIEW_METHOD } };
  // The Architect may only be left out when this run's acceptance waits for a Security review.
  const acceptanceStep = run.steps.find((entry) => entry.uses === "delivery.acceptance");
  const upstream = acceptanceStep ? ancestorsOf(run.steps, acceptanceStep.id) : new Set<string>();
  const securityReviews = run.steps.some((entry) => entry.uses === "delivery.owner_review" && entry.params?.templateKey === "security-owner" && upstream.has(entry.id));
  const skip = securityReviews ? { sessionId, change, log: selects(step.params?.templateKey, "architect-owner") } : undefined;
  const ownSteps = new Set<string>(OWN_STEP_KEYS.filter((key) => hasOwnReviewStep(run.steps, key)));
  const matches = ownerMatches(run.projectId, change.files, skip, sessionId).filter((match) => selects(step.params?.templateKey, (match.playbook as { templateKey?: string }).templateKey, ownSteps));
  if (!matches.length) return { status: "skipped", detail: `${step.role}: nothing in the change needs this review.`, silent: true };
  const decisions: OwnerDecisionSummary[] = [];
  // The plan step says the plan's text, which its planner wrote: reviewers get what a person said from the records only.
  const notes = context.thread(run.steps.filter((entry) => entry.uses === "delivery.plan").map((entry) => entry.id));
  const thread = listThread(run.id);
  const previous = withIntegrationRequests(session!, previousRound(run.steps, thread));
  const sentBack = thread.filter((message) => message.kind === "handback").map((message) => [message.summary, ...(message.reasons ?? [])].join("\n"));
  for (const match of matches) {
    decisions.push(await reviewUnlessUnchanged(sessionId, match, change, deps.owner, notes, previous, sentBack));
  }
  const combined = combineOwnerDecisions(decisions);
  return {
    status: "done",
    outcome: combined.status === "changes_requested" ? "request_changes" : combined.status === "escalate" ? "escalate" : "pass",
    summary: decisions.map((decision) => `${decision.ownerName} ${decision.decision.replace("_", " ")}: ${decision.summary}`).join("\n"),
    reasons: combined.status === "changes_requested" ? combined.reasons : undefined,
    data: { method: REVIEW_METHOD, decisions, files: change.files, judged: change.judged, mustAskFree: change.mustAskFree === true, runIds: decisions.flatMap((decision) => decision.passRunIds ?? decision.runId ?? []) }
  };
});

function sameJudged(judged: ReadonlyArray<JudgedChange | undefined>): JudgedChange | undefined {
  const [first] = judged;
  return first && judged.every((other) => other?.commit === first.commit && other.tree === first.tree && other.from === first.from) ? first : undefined;
}

/**
 * Whether an owner review step gave its owner's answer, or was not needed: one that was blocked, cancelled, failed or has
 * not finished is an owner who did not answer, so the owners settle no loosening (policy.md section 7).
 */
export function ownerAnswered(state: Pick<StepState, "status" | "skip" | "outcome"> | undefined): boolean {
  if (!state) return false;
  if (state.status === "skipped") return state.skip === "not_needed" || state.skip === "unavailable";
  return state.status === "done" && state.outcome !== "failed";
}

export const acceptance = guarded(async (context, bag) => {
  const { run, step, deps } = context;
  const sessionId = run.subject.sessionId!;
  const session = getSessionById(sessionId);
  if (!session || session.status === "failed") return { status: "done", outcome: "failed", summary: endedSummary(session, "The work was stopped.") };
  if (!bag.turn) return session.status === "completed" ? { status: "done", outcome: "pass", summary: "The work was accepted." } : waiting(context);
  if (!bag.inspection) return waiting(context);

  // Every owner review upstream, not only the direct inputs: a rewired graph must not lose an owner's objection.
  const upstream = ancestorsOf(run.steps, step.id);
  const reviews = run.steps.filter((entry) => upstream.has(entry.id) && entry.uses === "delivery.owner_review").map((definition) => ({ definition, state: run.states[definition.id] }));
  const decisions: OwnerDecisionSummary[] = [];
  const files = new Set<string>();
  let unreadable = false;
  // Whether every review read a change that does nothing on the must-ask list that no person answered.
  let mustAskFree = true;
  // Whether every owner review upstream gave its answer: one that was blocked, cancelled or failed is an owner who did not.
  let everyOwnerAnswered = true;
  // What each owner step judged; the reviews only count as approval of one commit when all judged the same.
  const judged: Array<JudgedChange | undefined> = [];
  // Where "*others" stands in for the Quality Manager, a blocked or cancelled one leaves it unasked too.
  const standsIn = !hasOwnReviewStep(context.run.steps, QUALITY_MANAGER_TEMPLATE_KEY) && listPlaybooks({ projectIds: [context.run.projectId] }).some((playbook) => playbook.templateKey === QUALITY_MANAGER_TEMPLATE_KEY);
  for (const review of reviews) {
    const data = review.state.data as { decisions?: OwnerDecisionSummary[]; files?: string[]; unreadable?: boolean; judged?: JudgedChange; mustAskFree?: boolean } | undefined;
    if (data?.decisions?.length) judged.push(data.judged);
    if (data?.decisions?.length && data.mustAskFree !== true) mustAskFree = false;
    unreadable ||= Boolean(data?.unreadable);
    if (!ownerAnswered(review.state)) everyOwnerAnswered = false;
    decisions.push(...(data?.decisions ?? []));
    data?.files?.forEach((file) => files.add(file));
    // A review that crashed or ran out of budget is never an approval; nor is a UX or Quality review that was blocked or
    // cancelled.
    const required = OWN_STEP_KEYS.some((key) => isReviewOf(review.definition, key)) || (standsIn && isReviewOf(review.definition, "*others"));
    const unfinished = required && review.state.status === "skipped" && (review.state.skip === "blocked" || review.state.skip === "cancelled");
    if (unfinished || (review.state.status === "done" && review.state.outcome === "failed" && !data?.decisions)) {
      decisions.push({ ownerId: review.definition.id, ownerName: review.definition.role, decision: "unavailable", summary: review.state.detail ?? "The review did not run." });
    }
  }
  // The same order whichever review finished first.
  const order = ownerMatches(run.projectId, [...files], undefined, sessionId).map((match) => match.playbook.id);
  decisions.sort((a, b) => order.indexOf(a.ownerId) - order.indexOf(b.ownerId));
  // The owners settle a loosening Security judged not exploitable when none of them disagrees (policy.md section 7), and
  // only about one commit that every review judged.
  const one = sameJudged(judged);
  if (!unreadable && everyOwnerAnswered) settleWeakeningByOwners(decisions, { projectId: run.projectId, sessionId, where: "Finished work", commit: one?.commit, mustAskFree: mustAskFree && Boolean(one) });
  const review: OwnerGateResult = unreadable
    ? { status: "escalate", decisions: [], summary: "The app could not read what this work changed, so the owners could not review it.", recommendation: "Look at the session's branch yourself." }
    : decisions.length
      ? ({ ...combineOwnerDecisions(decisions), files: [...files], judged: sameJudged(judged) } as OwnerGateResult)
      : { status: "none" };

  const result = await concludeFinishedTurn(sessionId, bag.turn, bag.inspection, review, deps.finishedWork);
  bag.turnResult = result;
  if (result.action === "accepted") return { status: "done", outcome: "pass", summary: "Accepted automatically: the checks and reviews passed." };
  if (result.action === "owner_changes_requested") {
    bag.turn = undefined;
    return { status: "done", outcome: "request_changes", summary: "The owners asked for changes.", reasons: result.reasons };
  }
  if (result.action === "unfinished_handed_back") {
    bag.turn = undefined;
    return { status: "done", outcome: "request_changes", summary: "The work was not finished; it went back to the agent.", reasons: result.reasons };
  }
  if (result.action === "skipped") {
    const ended = getSessionById(sessionId);
    if (ended?.status === "executing") return { status: "waiting", detail: "The session went on; its next turn is checked." };
    return ended?.status === "completed" ? { status: "done", outcome: "pass", summary: "The work was accepted." } : { status: "done", outcome: "failed", summary: endedSummary(ended, "The work was stopped.") };
  }
  return { status: "waiting", awaitingPerson: true, ref: result.action === "asked" ? { decisionId: result.decisionId } : undefined, detail: "Waiting for you to decide about the finished work." };
});

export const integrate = guarded(({ run }) => {
  const sessionId = run.subject.sessionId!;
  const session = getSessionById(sessionId);
  if (!session) return { status: "done", outcome: "failed", summary: "The session no longer exists." };
  if (!integrationEnabled(run.projectId)) return { status: "skipped", detail: "The project runs one session at a time: there is nothing to combine." };
  const integration = session.integrationState;
  if (!integration) return { status: "skipped", detail: "There is no branch to combine." };
  if (integration.status === "merged") return { status: "done", outcome: "pass", summary: `Merged ${sessionId} into rf/integration.` };
  if (integration.status === "awaiting_review") return { status: "waiting", awaitingPerson: true, detail: "Waiting for your decision about combining it." };
  if (integration.status === "escalated") return { status: "done", outcome: "failed", summary: integration.message ?? "Could not be combined." };
  return { status: "waiting", detail: integration.status === "queued" || integration.status === "merging" ? "Waiting to be combined." : `Sent back: ${integration.message ?? integration.status}` };
});

