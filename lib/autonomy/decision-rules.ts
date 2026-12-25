/**
 * Standing decision rules: what a rule may cover, which rule matches a question, and who may create or revoke one.
 * Nothing answers a question from a rule: `matchDecisionRule` only reports a verdict and no app code calls this module.
 * Scope and matching are read from structured fields only, never from question, context, advice or answer text, and no
 * model is asked. A change to this file needs a person (`diffHardStopPaths`).
 */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { canAnswerDecision } from "@/lib/autonomy/decisions";
import { canChangePolicy } from "@/lib/autonomy/policy-store";
import {
  createDecisionRule,
  getAttentionItem,
  getDecisionRule,
  getImprovementTask,
  getProjectById,
  improvementTaskProjectId,
  listActiveDecisionRules,
  listUsers,
  revokeDecisionRule
} from "@/lib/mock-db";
import type { AttentionItem, DecisionAction, DecisionRecord, DecisionRule, DecisionRuleChoice, User } from "@/lib/types";

/** The reasons a held merge may be turned down for by rule. Any other value never matches. */
const HELD_MERGE_REASONS: readonly string[] = ["protected_file", "owner_escalated", "owner_changes"];

/** The only questions a `reject` rule may cover. `always_ask` may cover any: it can only keep a question open. */
const REJECTABLE: ReadonlyArray<{ actionType: DecisionAction["type"]; ruleId: string; reasons: "none" | "held_merge" }> = [
  { actionType: "dispatch_tasks", ruleId: "task_dispatch", reasons: "none" },
  { actionType: "close_task", ruleId: "task_dispatch", reasons: "none" },
  { actionType: "integration_review", ruleId: "owner_review", reasons: "held_merge" }
];

export const DISPATCH_RULE_WARNING =
  "If rules are ever made to answer, a task dispatch rule would cover more than the tasks in the question it was made from: it would turn down every later start-work batch the app would ask about in this project (except a batch with a task marked to always ask), security fixes included, and those tasks would not be asked about again.";

export interface RuleScope {
  projectId: string;
  actionType: DecisionAction["type"];
  ruleId: string;
  reasonCodes: string[];
  requireAllOwnersApproved: boolean;
}

/** Why no rule matched: the check that refused. */
export type NoMatchCode =
  | "not_open"
  | "unreadable_reason_codes"
  | "no_rule"
  | "owners_not_all_approved"
  | "kind_not_rejectable"
  | "reason_codes_not_allowed"
  | "not_a_dispatch_batch"
  | "task_not_eligible"
  | "creator_not_allowed";

export type RuleMatch = { verdict: "reject"; rule: DecisionRule } | { verdict: "ask"; rule: DecisionRule } | { verdict: "none"; code: NoMatchCode };

/** Sorted and without repeats. Missing is the empty set; anything that is not a list of strings cannot be read. */
function reasonSet(value: unknown): string[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((code) => typeof code !== "string")) {
    return undefined;
  }
  return [...new Set(value as string[])].sort();
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((code, index) => code === b[index]);

/** Why a `reject` rule may not cover this kind of question, if it may not. */
function rejectRefusal(actionType: DecisionAction["type"], ruleId: string, reasons: string[]): "kind_not_rejectable" | "reason_codes_not_allowed" | undefined {
  const kind = REJECTABLE.find((entry) => entry.actionType === actionType && entry.ruleId === ruleId);
  if (!kind) {
    return "kind_not_rejectable";
  }
  const allowed = kind.reasons === "none" ? reasons.length === 0 : reasons.length > 0 && reasons.every((code) => HELD_MERGE_REASONS.includes(code));
  return allowed ? undefined : "reason_codes_not_allowed";
}

/** The same person must be able to change the policy and to answer this question. */
function mayReject(user: User, item: AttentionItem): boolean {
  return user.active && canChangePolicy(user, item.projectId) && canAnswerDecision(user, item);
}

const findUser = (userId: string) => listUsers().find((user) => user.id === userId);

/** A dispatch rule covers start-work batches only, and none with a task that is marked to ask first or cannot be checked. */
function dispatchRefusal(decision: DecisionRecord, projectId: string): "not_a_dispatch_batch" | "task_not_eligible" | undefined {
  if (decision.action.type !== "dispatch_tasks") {
    return undefined;
  }
  if (!decision.dedupeKey.startsWith("dispatch:")) {
    return "not_a_dispatch_batch";
  }
  const eligible = (taskId: string) => {
    const task = getImprovementTask(taskId);
    return Boolean(task && !task.askBeforeStart && improvementTaskProjectId(task) === projectId);
  };
  return decision.action.taskIds.length > 0 && decision.action.taskIds.every(eligible) ? undefined : "task_not_eligible";
}

/** Read-only: says what the stored rules would do with an open question. It answers nothing and writes nothing. */
export function matchDecisionRule(itemId: string): RuleMatch {
  const none = (code: NoMatchCode): RuleMatch => ({ verdict: "none", code });
  const item = getAttentionItem(itemId);
  if (!item || item.kind !== "decision" || !item.decision || item.status !== "open") {
    return none("not_open");
  }
  const decision = item.decision;
  const reasons = reasonSet(decision.reasonCodes);
  if (!reasons) {
    return none("unreadable_reason_codes");
  }
  const inScope = listActiveDecisionRules(item.projectId).filter(
    (rule) =>
      (rule.choice === "reject" || rule.choice === "always_ask") &&
      rule.actionType === decision.action.type &&
      rule.ruleId === decision.ruleId &&
      sameSet(rule.reasonCodes, reasons)
  );
  if (!inScope.length) {
    return none("no_rule");
  }
  const matching = inScope.filter((rule) => !rule.requireAllOwnersApproved || decision.ownersAllApproved === true);
  if (!matching.length) {
    return none("owners_not_all_approved");
  }
  // The narrower rule first, then the older one.
  matching.sort(
    (a, b) =>
      Number(Boolean(b.requireAllOwnersApproved)) - Number(Boolean(a.requireAllOwnersApproved)) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id, "en", { numeric: true })
  );
  // Asking wins over rejecting, and stays in force whatever happens to the person who made the rule.
  const ask = matching.find((rule) => rule.choice === "always_ask");
  if (ask) {
    return { verdict: "ask", rule: ask };
  }
  const refusal = rejectRefusal(decision.action.type, decision.ruleId, reasons) ?? dispatchRefusal(decision, item.projectId);
  if (refusal) {
    return none(refusal);
  }
  const rule = matching.find((candidate) => {
    const creator = findUser(candidate.createdByUserId);
    return creator !== undefined && mayReject(creator, item);
  });
  return rule ? { verdict: "reject", rule } : none("creator_not_allowed");
}

const ACTION_WORDS: Record<DecisionAction["type"], string> = {
  approve_plan: "plan approval",
  accept_work: "finished work",
  apply_proposal: "playbook change",
  resume_session: "stopped session",
  dispatch_tasks: "start work",
  release_plan: "waiting plan",
  integration_review: "held merge",
  policy_change: "policy change",
  tool_permission: "tool permission",
  agent_question: "agent question",
  record_only: "merge or deploy record",
  close_task: "close task",
  owners_review_dispute: "owners review dispute",
  workflow_step: "workflow step",
  workflow_change: "workflow change"
};

const REASON_WORDS: Record<string, string> = {
  protected_file: "a protected file is changed",
  owner_escalated: "an owner asked for a person",
  owner_changes: "an owner asked for changes"
};

function policyRuleWords(ruleId: string): string {
  const words = (text: string) => text.replace(/_/g, " ");
  return ruleId.startsWith("hard_stop:") ? `the hard stop "${words(ruleId.slice("hard_stop:".length))}"` : words(ruleId);
}

function describeRule(choice: DecisionRuleChoice, scope: RuleScope): string {
  const project = getProjectById(scope.projectId)?.name ?? scope.projectId;
  const reasons = scope.reasonCodes.map((code) => REASON_WORDS[code] ?? "a reason this version does not know").join(" and ");
  const sentences = [
    `Rule stored: ${choice === "reject" ? "turn down" : "keep asking a person about"} "${ACTION_WORDS[scope.actionType]}" questions in ${project}`,
    `that stopped because of ${policyRuleWords(scope.ruleId)}${reasons ? `, where ${reasons}` : ""}${scope.requireAllOwnersApproved ? ", only when every owner approved" : ""}.`
  ];
  const description = `${sentences.join(" ")} Stored rules answer nothing today.`;
  return choice === "reject" && scope.actionType === "dispatch_tasks" ? `${description} ${DISPATCH_RULE_WARNING}` : description;
}

export type CreateRuleResult =
  | { ok: true; rule: DecisionRule; description: string }
  | {
      ok: false;
      error: "not_found" | "invalid_choice" | "forbidden_user" | "forbidden_policy" | "forbidden_answer" | "scope_not_allowed" | "scope_mismatch";
    };

/**
 * Stores a rule made from one question. The scope, project included, comes from the question; `shown` is what the person
 * was told, and a difference refuses. The user is read from the store, so a role passed by a caller counts for nothing.
 */
export function createRule(input: {
  itemId: string;
  userId: string;
  choice: DecisionRuleChoice;
  requireAllOwnersApproved?: boolean;
  shown: RuleScope;
}): CreateRuleResult {
  const item = getAttentionItem(input.itemId);
  if (!item || item.kind !== "decision" || !item.decision) {
    return { ok: false, error: "not_found" };
  }
  if (input.choice !== "reject" && input.choice !== "always_ask") {
    return { ok: false, error: "invalid_choice" };
  }
  const user = findUser(input.userId);
  if (!user?.active) {
    return { ok: false, error: "forbidden_user" };
  }
  if (!canChangePolicy(user, item.projectId)) {
    return { ok: false, error: "forbidden_policy" };
  }
  if (!canAnswerDecision(user, item)) {
    return { ok: false, error: "forbidden_answer" };
  }
  const reasons = reasonSet(item.decision.reasonCodes);
  if (!reasons || (input.choice === "reject" && rejectRefusal(item.decision.action.type, item.decision.ruleId, reasons))) {
    return { ok: false, error: "scope_not_allowed" };
  }
  // A question no reject rule could match must not become a rule that turns down other batches.
  if (input.choice === "reject" && dispatchRefusal(item.decision, item.projectId)) {
    return { ok: false, error: "scope_not_allowed" };
  }
  const scope: RuleScope = {
    projectId: item.projectId,
    actionType: item.decision.action.type,
    ruleId: item.decision.ruleId,
    reasonCodes: reasons,
    requireAllOwnersApproved: input.requireAllOwnersApproved === true
  };
  const shownReasons = reasonSet(input.shown.reasonCodes);
  const asShown =
    input.shown.projectId === scope.projectId &&
    input.shown.actionType === scope.actionType &&
    input.shown.ruleId === scope.ruleId &&
    input.shown.requireAllOwnersApproved === scope.requireAllOwnersApproved &&
    shownReasons !== undefined &&
    sameSet(shownReasons, scope.reasonCodes);
  if (!asShown) {
    return { ok: false, error: "scope_mismatch" };
  }
  const rule = createDecisionRule({
    projectId: scope.projectId,
    choice: input.choice,
    actionType: scope.actionType,
    ruleId: scope.ruleId,
    reasonCodes: scope.reasonCodes,
    ...(scope.requireAllOwnersApproved ? { requireAllOwnersApproved: true } : {}),
    createdByUserId: user.id
  });
  const description = describeRule(input.choice, scope);
  recordAutopilotEvent({
    projectId: rule.projectId,
    actor: user.id,
    ruleId: "decision_rule",
    kind: "recorded",
    summary: `Stored decision rule ${rule.id}`,
    outcome: description,
    refs: { decisionRuleId: rule.id, decisionId: item.id }
  });
  return { ok: true, rule, description };
}

export type RevokeRuleResult = { ok: true; rule: DecisionRule } | { ok: false; error: "not_found" | "forbidden_user" | "forbidden_policy" };

/** Takes effect at once. A second revoke changes nothing. */
export function revokeRule(input: { ruleId: string; userId: string }): RevokeRuleResult {
  const rule = getDecisionRule(input.ruleId);
  if (!rule) {
    return { ok: false, error: "not_found" };
  }
  const user = findUser(input.userId);
  if (!user?.active) {
    return { ok: false, error: "forbidden_user" };
  }
  if (!canChangePolicy(user, rule.projectId)) {
    return { ok: false, error: "forbidden_policy" };
  }
  const revoked = revokeDecisionRule(rule.id, { revokedReason: "person", revokedByUserId: user.id }) ?? rule;
  if (!rule.revokedAt) {
    recordAutopilotEvent({
      projectId: rule.projectId,
      actor: user.id,
      ruleId: "decision_rule",
      kind: "recorded",
      summary: `Revoked decision rule ${rule.id}`,
      outcome: "revoked",
      refs: { decisionRuleId: rule.id }
    });
  }
  return { ok: true, rule: revoked };
}
