import { randomBytes } from "node:crypto";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { answerMayBeInProgress, latestQuestion } from "@/lib/autonomy/decision-keys";
import { canChangePolicy, loadPolicy } from "@/lib/autonomy/policy-store";
import { buildRecommendation } from "@/lib/autonomy/recommendation";
import type { AdviceBasis } from "@/lib/autonomy/recommendation";
import { MERGED_BY_HAND, whyPersonAccepts } from "@/lib/autonomy/who-accepted";
import { getRuntimeSessionById } from "@/lib/claude/runtime-session-repo";
import { offerToDelegate } from "@/lib/delegate/trial";
import { emitDispatchEvent } from "@/lib/dispatch/events";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  answerDecisionItem,
  createDecisionItem,
  findDecisionByKey,
  getAttentionItem,
  getPlaybookProposal,
  getUserById,
  hasProjectAccess,
  inWriteTransaction,
  listUsers,
  setDecisionOutcome,
  withdrawDecisionItem
} from "@/lib/mock-db";
import type { MustAskEffect } from "@/lib/must-ask/effects";
import { needsPersonToChoose } from "@/lib/must-ask/gate";
import { writeNo } from "@/lib/must-ask/held-noes";
import { MAX_APPROVAL_NOTE_CHARS } from "@/lib/playbooks/plan-decisions";
import { proposalRaisesCost } from "@/lib/playbooks/proposals";
import { redactText } from "@/lib/playbooks/text";
import { CONTINUE_FAILED_OUTCOME } from "@/lib/session-status";
import type { AttentionItem, DecisionAction, DecisionOption, User } from "@/lib/types";

const logger = getLogger("autonomy.decisions");

/**
 * Decision requests are the only way the app asks the user for something. Each one is an attention item of kind
 * "decision" with a plain-language question, what happened, why the app could not decide, what each option does, the
 * policy rule that required it and a link. The same question (dedupe key) is never asked twice; a block that can come
 * back after an answer is asked about with `requestDecisionAgain`.
 */
export interface DecisionDraft {
  projectId: string;
  dedupeKey: string;
  title: string;
  question: string;
  /** What happened, why the app cannot decide, what each option does. */
  context: string;
  options: DecisionOption[];
  ruleId: string;
  link?: string;
  severity?: AttentionItem["severity"];
  action: DecisionAction;
  /** For a question about starting tasks: what each asked for (`textsOf`, lib/autonomy/start-approval.ts). */
  taskTexts?: Record<string, string>;
  /** Shown to, and answered by, project members only, administrators included. */
  membersOnly?: boolean;
  /** What the advice shown with the question rests on; without it, no answer is suggested. */
  basis?: AdviceBasis;
  /** What on the owner's must-ask list a yes would let happen. */
  mustAsk?: MustAskEffect[];
  /** For whoever reads code: files, commits, sessions. Shown folded away under "Details", never needed to answer. */
  details?: string;
}

/** Characters of a question's details that are kept. */
export const MAX_DECISION_DETAILS = 8000;

export const APPROVE_OPTION: DecisionOption = { id: "approve", label: "Approve", description: "Go ahead." };
export const REJECT_OPTION: DecisionOption = { id: "reject", label: "Reject", description: "Do not do this." };

/** Decisions of a project share a batch per day when the policy delivers a digest, otherwise each stands alone. */
export function batchIdFor(projectId: string, delivery: "immediate" | "digest", now: Date = new Date()): string {
  return delivery === "digest" ? `${projectId}:${now.toISOString().slice(0, 10)}` : `${projectId}:${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
}

/** Advice never keeps a question from being asked. */
function adviceFor(draft: DecisionDraft): string | undefined {
  try {
    return buildRecommendation(draft, draft.basis);
  } catch (error) {
    logger.warn("could not build the advice for a decision", { projectId: draft.projectId, ruleId: draft.ruleId, error: serializeError(error) });
    return undefined;
  }
}

export function requestDecision(draft: DecisionDraft): { item: AttentionItem; created: boolean } {
  const existing = findDecisionByKey(draft.projectId, draft.dedupeKey);
  if (existing) {
    return { item: existing, created: false };
  }
  const delivery = loadPolicy(draft.projectId).rules.notifications.delivery;
  const item = createDecisionItem({
    projectId: draft.projectId,
    title: draft.title,
    detail: `${draft.question}\n\n${draft.context}`.trim(),
    recommendation: adviceFor(draft),
    severity: draft.severity ?? "warning",
    link: draft.link,
    membersOnly: draft.membersOnly,
    decision: {
      question: draft.question,
      options: draft.options,
      ruleId: draft.ruleId,
      dedupeKey: draft.dedupeKey,
      // Nothing else waits for what only the owner may decide, so those questions come together, one group a day, also
      // the daily one about work that waits before main. A stopped update is asked about at once.
      batchId: draft.ruleId.startsWith("must_ask:") && (draft.action.type !== "record_only" || draft.action.topic === "main_door") ? `${batchIdFor(draft.projectId, "digest")}:must-ask` : batchIdFor(draft.projectId, delivery),
      action: draft.action,
      ...(draft.mustAsk?.length ? { mustAsk: draft.mustAsk } : {}),
      ...(draft.taskTexts ? { taskTexts: draft.taskTexts } : {}),
      ...(draft.details ? { details: draft.details.length > MAX_DECISION_DETAILS ? `${draft.details.slice(0, MAX_DECISION_DETAILS - 1)}…` : draft.details } : {})
    }
  });
  recordAutopilotEvent({
    projectId: draft.projectId,
    ruleId: draft.ruleId,
    kind: "decision_requested",
    summary: draft.title,
    outcome: "asked the user",
    refs: { decisionId: item.id }
  });
  logger.info("decision requested", { projectId: draft.projectId, decisionId: item.id, ruleId: draft.ruleId, dedupeKey: draft.dedupeKey });
  offerToDelegate(draft.projectId);
  return { item, created: true };
}

/**
 * For a block that can come back after its question was answered: an open question is reused, an answered or withdrawn
 * one belongs to an earlier block and a new one is asked. Call it only when the block is there now, so a pass that
 * repeats itself finds the open question. `mayBeInProgress`: the caller cannot tell a new block from an answer that is
 * still being carried out, so a question answered a moment ago is returned as it is.
 */
export function requestDecisionAgain(draft: DecisionDraft, options: { mayBeInProgress?: boolean } = {}): { item: AttentionItem; created: boolean } {
  const { latest, nextKey } = latestQuestion(draft.projectId, draft.dedupeKey);
  if (latest && (latest.status === "open" || (options.mayBeInProgress && answerMayBeInProgress(latest)))) {
    return { item: latest, created: false };
  }
  return requestDecision({ ...draft, dedupeKey: nextKey });
}

/**
 * An answer could not be carried out and nothing else tries it again: the same question is open once more, with the same
 * text and action. `base` is its plain key.
 */
export function reopenQuestion(item: AttentionItem, base: string): AttentionItem {
  const { nextKey } = latestQuestion(item.projectId, base);
  const { answer: _answer, ...decision } = item.decision!;
  void _answer;
  const again = createDecisionItem({
    projectId: item.projectId,
    title: item.title,
    detail: item.detail,
    recommendation: item.recommendation,
    severity: item.severity,
    link: item.link,
    membersOnly: item.membersOnly,
    decision: { ...decision, dedupeKey: nextKey, reopens: item.id }
  });
  recordAutopilotEvent({
    projectId: item.projectId,
    ruleId: decision.ruleId,
    kind: "decision_requested",
    summary: item.title,
    outcome: "asked the user again: the last answer could not be carried out",
    refs: { decisionId: again.id }
  });
  logger.info("decision asked again", { projectId: item.projectId, decisionId: again.id, earlierDecisionId: item.id, ruleId: decision.ruleId });
  offerToDelegate(item.projectId);
  return again;
}

/** Withdraws the open decision with this key (for example the agent resumed and the question went away). */
export function withdrawDecision(projectId: string, dedupeKey: string): void {
  const existing = findDecisionByKey(projectId, dedupeKey);
  if (existing) {
    withdrawDecisionItem(existing.id);
  }
}

/** Who answers, by account id. `role` is accepted so a whole user can be passed, and ignored. */
export type Answerer = Pick<User, "id"> & Partial<Pick<User, "role">>;

/** Whether a question is about going over a budget, the policy (which holds the limits) or making a playbook cost more. */
function decidesSpending(item: AttentionItem): boolean {
  const { ruleId, action } = item.decision!;
  if (ruleId === "spend" || action.type === "policy_change") {
    return true;
  }
  const proposal = action.type === "apply_proposal" ? getPlaybookProposal(action.proposalId) : undefined;
  return proposal !== undefined && proposalRaisesCost(proposal);
}

/**
 * Who may answer: members of the project and administrators. Policy changes need someone allowed to change the policy,
 * a workflow change an administrator, a tool permission the conversation's owner (no administrator override).
 * Questions about spending are for people only: the operator's and a delegate's answer is refused whatever its option,
 * and the question stays open. The account is read from the store: a role or kind the caller passes counts for
 * nothing, and an account that is switched off or does not exist answers nothing. Which option lets something on the
 * must-ask list happen is checked when it is chosen (`answerDecision`): sending such work back is open to all of them.
 */
export function canAnswerDecision(caller: Answerer, item: AttentionItem): boolean {
  const user = getUserById(caller.id);
  if (!user?.active || item.kind !== "decision" || !item.decision) {
    return false;
  }
  if (item.membersOnly && !hasProjectAccess(user.id, item.projectId)) {
    return false;
  }
  if (user.kind !== "person" && decidesSpending(item)) {
    return false;
  }
  // Work that waits before main: the operator may undo it, a delegate answers nothing (only a person may allow it).
  if (user.kind === "delegate" && item.decision.action.type === "record_only" && item.decision.action.topic === "main_door") {
    return false;
  }
  if (item.decision.action.type === "tool_permission") {
    const conversation = getRuntimeSessionById(item.decision.action.runtimeSessionId);
    return conversation?.userId === user.id && conversation.projectId === item.projectId && hasProjectAccess(user.id, item.projectId);
  }
  if (item.decision.action.type === "policy_change") {
    return canChangePolicy(user, item.projectId);
  }
  if (item.decision.action.type === "workflow_change") {
    return user.role === "admin";
  }
  // Closing a task, or letting slices of a design go on or dropping them, changes the improvement queue, which only power users, admins and the project's operator manage.
  if (item.decision.action.type === "close_task" || isSliceQuestion(item)) {
    return user.role === "admin" || ((user.role === "power_user" || user.kind === "operator") && hasProjectAccess(user.id, item.projectId));
  }
  return user.role === "admin" || hasProjectAccess(user.id, item.projectId);
}

/** Later slices of a design wait for one that will not be merged (lib/autonomy/slice-order.ts). */
const isSliceQuestion = (item: AttentionItem): boolean => item.decision?.action.type === "record_only" && item.decision.action.topic === "earlier_slice";

/** The person who asked for a workflow change may approve it only when there is no other active administrator. */
function isOwnRequest(userId: string, action: DecisionAction): boolean {
  return action.type === "workflow_change" && action.requestedByUserId === userId && listUsers().some((user) => user.role === "admin" && user.active && user.id !== userId);
}

/** Why this account may not give this one answer, where it may answer the question. Read by `answerDecision` and by the page that offers the answers. */
function whyOptionRefused(userId: string, item: AttentionItem, optionId: string): { error: "forbidden" | "needs_person"; why: string } | undefined {
  const { action } = item.decision!;
  if (optionId === "approve" && isOwnRequest(userId, action)) {
    return { error: "forbidden", why: "You asked for this change, so another administrator decides about it." };
  }
  const kind = getUserById(userId)?.kind;
  if (kind === "person") {
    return undefined;
  }
  // Its yes would not count at the merge, and the work would be held there. Sending the work back or stopping it approves
  // nothing, so other accounts than a person's may still do that.
  // "Already merged by hand" is offered only by questions of older code, and no longer taken (decision 0066).
  const why = action.type === "integration_review" && optionId === MERGED_BY_HAND ? "Older questions offered this answer; it is no longer taken." : optionId === "accept" ? whyPersonAccepts(item.decision) : undefined;
  if (why) return { error: "needs_person", why };
  // A yes to something on the owner's must-ask list, or an answer only a person gives (gate.ts).
  return needsPersonToChoose(item, optionId, kind) ? { error: "forbidden", why: "Only a person may choose this answer." } : undefined;
}

/** What to say in place of an answer's button when this account may not give the answer; undefined when it may. */
export function whyCannotAnswer(userId: string, item: AttentionItem, optionId: string): string | undefined {
  if (!canAnswerDecision({ id: userId }, item)) {
    return "Your account may not answer this question.";
  }
  const refused = whyOptionRefused(userId, item, optionId);
  return refused && (refused.error === "needs_person" ? `Only a person can give this answer. ${refused.why}` : refused.why);
}

export type AnswerResult =
  | { ok: true; alreadyAnswered: boolean; item: AttentionItem; outcome?: string }
  | { ok: false; error: "not_found" | "forbidden" | "invalid_option" | "text_required" }
  /** Only a person may give this answer; the question stays open. */
  | { ok: false; error: "needs_person"; why: string };

/**
 * Answers a decision and continues the flow it was blocking. Safe to call twice: the first answer wins and the second
 * returns it without repeating the side effect. Authorization happens here, not in the caller.
 */
/** Questions whose answer may be a no about held work (`noesOfAnswer`, lib/integration.ts). */
function noAboutHeldWork(item: AttentionItem): boolean {
  const action = item.decision?.action;
  return action?.type === "integration_review" || (action?.type === "record_only" && action.topic === "main_door");
}

export async function answerDecision(input: {
  itemId: string;
  user: Answerer;
  optionId: string;
  text?: string;
}): Promise<AnswerResult> {
  const item = getAttentionItem(input.itemId);
  if (!item || item.kind !== "decision" || !item.decision) {
    return { ok: false, error: "not_found" };
  }
  if (!canAnswerDecision(input.user, item)) {
    return { ok: false, error: "forbidden" };
  }
  if (item.status !== "open") {
    return { ok: true, alreadyAnswered: true, item, outcome: item.decision.answer?.outcome };
  }
  const option = item.decision.options.find((candidate) => candidate.id === input.optionId);
  if (!option) {
    return { ok: false, error: "invalid_option" };
  }
  const refused = whyOptionRefused(input.user.id, item, option.id);
  if (refused?.error === "needs_person") {
    logger.info("an answer was refused: only a person may give it", { projectId: item.projectId, decisionId: item.id, userId: input.user.id });
    return { ok: false, error: refused.error, why: refused.why };
  }
  if (refused) {
    return { ok: false, error: "forbidden" };
  }
  if (option.id === "approve" && isOwnRequest(input.user.id, item.decision.action)) {
    return { ok: false, error: "forbidden" };
  }
  // Free text goes on to an agent or a log: anything that looks like a secret is stripped first.
  const redacted = input.text ? redactText(input.text.trim()) : undefined;
  const text = redacted?.slice(0, MAX_APPROVAL_NOTE_CHARS);
  if (option.needsText && !text) {
    return { ok: false, error: "text_required" };
  }

  const answer = {
    optionId: option.id,
    text,
    ...(redacted ? { textCut: redacted.length > MAX_APPROVAL_NOTE_CHARS } : {}),
    answeredByUserId: input.user.id,
    answeredAt: new Date().toISOString()
  };
  // A no about held work is written in the same transaction as the answer (decision 0066, rule 5 of "One rule for every
  // no"), so that a stop in between loses neither: the refusal counts from the answer on, and the integration worker
  // carries the no out where the rest of the answer did not get to it (`carryOutPersonNoes`).
  const noes = noAboutHeldWork(item) ? (await import("@/lib/integration")).noesOfAnswer(item, option.id, answer) : [];
  const answered = inWriteTransaction(() => {
    const done = answerDecisionItem(item.id, answer);
    if (done) for (const no of noes) writeNo(item.projectId, no);
    return done;
  });
  if (!answered) {
    return { ok: true, alreadyAnswered: true, item: getAttentionItem(item.id) ?? item };
  }

  // A person's answer about sessions: their owners' stored answers are not reused for what comes after it.
  try {
    const { forgetOwnerAnswersAfter } = await import("@/lib/integration-review");
    forgetOwnerAnswersAfter(answered);
  } catch (error) {
    logger.error("could not drop the owners' stored answers after a person's answer", { projectId: item.projectId, decisionId: item.id, error: error instanceof Error ? error.message : "unknown" });
  }
  let outcome: string;
  try {
    if (isSliceQuestion(answered)) {
      const { answerSliceQuestion } = await import("@/lib/autonomy/slice-order");
      outcome = answerSliceQuestion(answered, option.id);
    } else {
      const { runDecisionContinuation } = await import("@/lib/autonomy/continuations");
      outcome = await runDecisionContinuation(answered, option, text, input.user);
    }
  } catch (error) {
    outcome = CONTINUE_FAILED_OUTCOME;
    logger.error("decision continuation failed", {
      projectId: item.projectId,
      decisionId: item.id,
      userId: input.user.id,
      error: error instanceof Error ? error.message : "unknown"
    });
  }
  setDecisionOutcome(item.id, outcome);
  emitDispatchEvent(item.projectId, "decision_answered");
  recordAutopilotEvent({
    projectId: item.projectId,
    actor: input.user.id,
    ruleId: item.decision.ruleId,
    kind: "decision_answered",
    summary: `${item.title}: ${option.label}`,
    outcome,
    refs: { decisionId: item.id }
  });
  return { ok: true, alreadyAnswered: false, item: getAttentionItem(item.id) ?? answered, outcome };
}
