import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRule, DISPATCH_RULE_WARNING, matchDecisionRule, revokeRule } from "@/lib/autonomy/decision-rules";
import type { NoMatchCode, RuleScope } from "@/lib/autonomy/decision-rules";
import { requestDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import {
  answerDecisionItem,
  createDecisionItem,
  createDecisionRule,
  createImprovementTaskFromPlaybook,
  createProject,
  CURRENT_DATA_SCHEMA_VERSION,
  deleteProjectWithOptions,
  getAttentionItem,
  getDataSchemaVersionForTests,
  getDecisionRule,
  listActiveDecisionRules,
  listAutopilotAudit,
  patchImprovementTask,
  runDataUpgrades,
  updateUserRole
} from "@/lib/mock-db";
import { diffHardStopPaths } from "@/lib/playbooks/owner-review";
import type { DecisionAction, DecisionRecord, DecisionRule, DecisionRuleChoice } from "@/lib/types";

import { makePassableTempDir } from "./temp";

const PROJECT = "p-recursive-core";
const MERGE: DecisionAction = { type: "integration_review", sessionId: "s-1", tree: "t" };

/** Changes a stored record directly, for states the app has no setter for. */
function patchRecord(type: string, id: string, patch: object): void {
  const row = getDb().prepare("SELECT json FROM records WHERE type = ? AND id = ?").get(type, id) as { json: string };
  getDb()
    .prepare("UPDATE records SET json = ? WHERE type = ? AND id = ?")
    .run(JSON.stringify({ ...(JSON.parse(row.json) as object), ...patch }), type, id);
}

const deactivate = (userId: string) => patchRecord("user", userId, { active: false });
const removeFromProject = (membershipId: string) => getDb().prepare("DELETE FROM records WHERE type = 'project_member' AND id = ?").run(membershipId);

let questions = 0;
function ask(decision: Partial<DecisionRecord> = {}, options: { projectId?: string; membersOnly?: boolean } = {}) {
  questions += 1;
  return createDecisionItem({
    projectId: options.projectId ?? PROJECT,
    title: "Question",
    detail: "d",
    severity: "warning",
    membersOnly: options.membersOnly,
    decision: { question: "q", options: [], ruleId: "owner_review", dedupeKey: `k:${questions}`, batchId: "b", action: MERGE, ...decision }
  });
}

/** The worked example: a merge held for a protected file, which every owner approved. */
const heldMerge = (decision: Partial<DecisionRecord> = {}, options: { projectId?: string; membersOnly?: boolean } = {}) =>
  ask({ reasonCodes: ["protected_file"], ownersAllApproved: true, ...decision }, options);

function task(projectId = PROJECT) {
  questions += 1;
  return createImprovementTaskFromPlaybook({ projectId, runId: "pr-1", title: `task ${questions}`, detail: "d", recommendation: "r" })!.id;
}

const dispatch = (taskIds: string[], decision: Partial<DecisionRecord> = {}) =>
  ask({ ruleId: "task_dispatch", dedupeKey: `dispatch:${taskIds.join(",")}:${(questions += 1)}`, action: { type: "dispatch_tasks", taskIds }, ...decision });

const close = (decision: Partial<DecisionRecord> = {}) =>
  ask({ ruleId: "task_dispatch", action: { type: "close_task", taskId: "it-1", fixedByTaskId: "it-2" }, ...decision });

/** A rule as stored, without the checks of `createRule`. */
function store(overrides: Partial<Omit<DecisionRule, "id" | "createdAt">> = {}) {
  return createDecisionRule({
    projectId: PROJECT,
    choice: "reject",
    actionType: "integration_review",
    ruleId: "owner_review",
    reasonCodes: ["protected_file"],
    createdByUserId: "u-admin",
    ...overrides
  });
}

const storeDispatch = (overrides: Partial<Omit<DecisionRule, "id" | "createdAt">> = {}) =>
  store({ actionType: "dispatch_tasks", ruleId: "task_dispatch", reasonCodes: [], ...overrides });

const storeClose = (overrides: Partial<Omit<DecisionRule, "id" | "createdAt">> = {}) =>
  store({ actionType: "close_task", ruleId: "task_dispatch", reasonCodes: [], ...overrides });

const refused = (itemId: string, code: NoMatchCode) => expect(matchDecisionRule(itemId)).toEqual({ verdict: "none", code });
const matched = (itemId: string, verdict: "reject" | "ask", rule: DecisionRule) =>
  expect(matchDecisionRule(itemId)).toMatchObject({ verdict, rule: { id: rule.id } });

const scopeOf = (overrides: Partial<RuleScope> = {}): RuleScope => ({
  projectId: PROJECT,
  actionType: "integration_review",
  ruleId: "owner_review",
  reasonCodes: ["protected_file"],
  requireAllOwnersApproved: false,
  ...overrides
});

const create = (itemId: string, overrides: Partial<Parameters<typeof createRule>[0]> = {}) =>
  createRule({ itemId, userId: "u-admin", choice: "reject", shown: scopeOf(), ...overrides });

describe("decision rule matching", () => {
  it("matches the worked example: a held merge, a protected file, every owner approved", () => {
    const rule = store({ requireAllOwnersApproved: true });
    matched(heldMerge().id, "reject", rule);
  });

  it("reads the reason codes as a set", () => {
    const rule = store({ reasonCodes: ["owner_changes", "protected_file"] });
    matched(heldMerge({ reasonCodes: ["protected_file", "owner_changes", "protected_file"] }).id, "reject", rule);
  });

  it("does not match when an owner objected, or when it is not known that every owner approved", () => {
    store({ requireAllOwnersApproved: true });
    refused(heldMerge({ ownersAllApproved: false }).id, "owners_not_all_approved");
    refused(heldMerge({ ownersAllApproved: undefined }).id, "owners_not_all_approved");
  });

  it("does not match when a hard stop or unread material is added to the reasons", () => {
    store();
    refused(heldMerge({ reasonCodes: ["protected_file", "hard_stop:credentials"] }).id, "no_rule");
    refused(heldMerge({ reasonCodes: ["protected_file", "unread_material"] }).id, "no_rule");
  });

  it("never turns down a held merge for a missing, empty or unknown reason, even under a rule with the same set", () => {
    for (const reasonCodes of [undefined, [], ["unread_material"], ["protected_file", "hard_stop:credentials"]]) {
      const rule = store({ reasonCodes: [...(reasonCodes ?? [])].sort() });
      refused(heldMerge({ reasonCodes }).id, "reason_codes_not_allowed");
      expect(revokeRule({ ruleId: rule.id, userId: "u-admin" }).ok).toBe(true);
    }
  });

  it("does not read reason codes that are not a list of strings", () => {
    store();
    refused(heldMerge({ reasonCodes: "protected_file" as unknown as string[] }).id, "unreadable_reason_codes");
    refused(heldMerge({ reasonCodes: [1] as unknown as string[] }).id, "unreadable_reason_codes");
  });

  it("never turns down a must-ask question", () => {
    const payments: DecisionAction = { type: "approve_plan", sessionId: "s-1" };
    const policy: DecisionAction = { type: "policy_change", patch: {}, requestedByUserId: "u-standard" };
    for (const [ruleId, action] of [["hard_stop:payments", payments], ["hard_stop:policy_change", policy]] as const) {
      store({ actionType: action.type, ruleId, reasonCodes: [] });
      refused(ask({ ruleId, action }).id, "kind_not_rejectable");
    }
  });

  it("allows reject only for the listed pairs of action type and rule", () => {
    const action: DecisionAction = { type: "accept_work", sessionId: "s-1" };
    store({ actionType: "accept_work" });
    refused(heldMerge({ action }).id, "kind_not_rejectable");
    store({ ruleId: "hard_stop:deletion" });
    refused(heldMerge({ ruleId: "hard_stop:deletion" }).id, "kind_not_rejectable");
  });

  it("needs the same project, action type, rule and reasons", () => {
    store({ projectId: "p-security-audit" });
    store({ actionType: "accept_work" });
    store({ ruleId: "plan_approval" });
    store({ reasonCodes: ["owner_changes"] });
    refused(heldMerge().id, "no_rule");
  });

  it("ignores a stored rule with any other choice", () => {
    store({ choice: "accept" as DecisionRuleChoice });
    refused(heldMerge().id, "no_rule");
  });

  it("ignores a revoked rule", () => {
    const rule = store();
    const item = heldMerge();
    matched(item.id, "reject", rule);
    expect(revokeRule({ ruleId: rule.id, userId: "u-admin" }).ok).toBe(true);
    refused(item.id, "no_rule");
  });

  it("matches only an open decision", () => {
    store();
    const item = heldMerge();
    answerDecisionItem(item.id, { optionId: "keep_out", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    refused(item.id, "not_open");
    refused("dec-missing", "not_open");
  });

  it("does not match an item that is not a decision", () => {
    store();
    const item = heldMerge();
    patchRecord("attention_item", item.id, { kind: "info" });
    refused(item.id, "not_open");
  });

  it("lets always ask beat reject, and keeps it after its maker is deactivated", () => {
    store({ requireAllOwnersApproved: true });
    const always = store({ choice: "always_ask", createdByUserId: "u-power" });
    const item = heldMerge();
    matched(item.id, "ask", always);
    deactivate("u-power");
    matched(item.id, "ask", always);
  });

  it("reports the narrower reject rule, then the older one", () => {
    const broad = store();
    const narrow = store({ requireAllOwnersApproved: true });
    const later = store({ requireAllOwnersApproved: true });
    patchRecord("decision_rule", broad.id, { createdAt: "2026-01-01T00:00:00.000Z" });
    patchRecord("decision_rule", narrow.id, { createdAt: "2026-02-01T00:00:00.000Z" });
    patchRecord("decision_rule", later.id, { createdAt: "2026-03-01T00:00:00.000Z" });
    const item = heldMerge();
    matched(item.id, "reject", narrow);
    patchRecord("decision_rule", later.id, { createdAt: "2026-01-15T00:00:00.000Z" });
    matched(item.id, "reject", later);
  });

  it("matches start-work batches and close questions with no reason codes", () => {
    const dispatchRule = storeDispatch();
    const closeRule = storeClose();
    matched(dispatch([task(), task()]).id, "reject", dispatchRule);
    matched(close().id, "reject", closeRule);
  });

  it("refuses a dispatch or close question that carries a reason code, even under a rule with that code", () => {
    storeDispatch({ reasonCodes: ["protected_file"] });
    storeClose({ reasonCodes: ["protected_file"] });
    refused(dispatch([task()], { reasonCodes: ["protected_file"] }).id, "reason_codes_not_allowed");
    refused(close({ reasonCodes: ["protected_file"] }).id, "reason_codes_not_allowed");
  });

  it("does not let a rule with a code match a question without one", () => {
    storeDispatch({ reasonCodes: ["protected_file"] });
    storeClose({ reasonCodes: ["protected_file"] });
    refused(dispatch([task()]).id, "no_rule");
    refused(close().id, "no_rule");
  });

  it("does not match a question about a recorded change", () => {
    storeDispatch();
    const id = task();
    refused(dispatch([id], { dedupeKey: `recorded_change:${id}` }).id, "not_a_dispatch_batch");
  });

  it("does not match a batch with a task marked to ask first", () => {
    storeDispatch();
    const marked = task();
    patchImprovementTask(marked, { askBeforeStart: { reason: "ask first", categories: [] } });
    refused(dispatch([task(), marked]).id, "task_not_eligible");
  });

  it("does not match a batch with a missing task, another project's task or no task", () => {
    storeDispatch();
    refused(dispatch([task(), "it-missing"]).id, "task_not_eligible");
    refused(dispatch([task(), task("p-security-audit")]).id, "task_not_eligible");
    refused(dispatch([]).id, "task_not_eligible");
  });

  it("ignores a reject rule whose maker was deactivated", () => {
    store({ createdByUserId: "u-power" });
    deactivate("u-power");
    refused(heldMerge().id, "creator_not_allowed");
  });

  it("ignores a reject rule whose maker is unknown", () => {
    store({ createdByUserId: "u-nobody" });
    refused(heldMerge().id, "creator_not_allowed");
  });

  it("ignores a reject rule whose maker may no longer change the policy", () => {
    store({ createdByUserId: "u-power" });
    updateUserRole("u-power", "standard");
    refused(heldMerge().id, "creator_not_allowed");
  });

  it("ignores a reject rule whose maker may not answer this question", () => {
    store();
    removeFromProject("pm-1");
    refused(heldMerge({}, { membersOnly: true }).id, "creator_not_allowed");
  });

  it("uses another maker's rule when the first may no longer make one", () => {
    store({ createdByUserId: "u-power" });
    const second = store();
    deactivate("u-power");
    matched(heldMerge().id, "reject", second);
  });
});

describe("creating and revoking a rule", () => {
  it("takes the scope from the question and records who made it", () => {
    const item = heldMerge();
    const result = create(item.id, { requireAllOwnersApproved: true, shown: scopeOf({ requireAllOwnersApproved: true }) });
    expect(result).toMatchObject({
      ok: true,
      rule: { projectId: PROJECT, choice: "reject", actionType: "integration_review", ruleId: "owner_review", reasonCodes: ["protected_file"], requireAllOwnersApproved: true, createdByUserId: "u-admin" }
    });
    if (!result.ok) return;
    expect(result.description).toContain("only when every owner approved");
    expect(result.description).toContain("answer nothing today");
    expect(result.description).not.toContain(DISPATCH_RULE_WARNING);
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ actor: "u-admin", ruleId: "decision_rule", refs: { decisionRuleId: result.rule.id, decisionId: item.id } });
    matched(item.id, "reject", result.rule);
  });

  it("says how far a dispatch reject rule would reach", () => {
    const item = dispatch([task()]);
    const shown = scopeOf({ actionType: "dispatch_tasks", ruleId: "task_dispatch", reasonCodes: [] });
    const result = create(item.id, { shown });
    expect(result.ok && result.description).toContain(DISPATCH_RULE_WARNING);
    const askRule = create(item.id, { shown, choice: "always_ask" });
    expect(askRule.ok && askRule.description).not.toContain(DISPATCH_RULE_WARNING);
  });

  it("names a hard stop in an always ask rule", () => {
    const item = ask({ ruleId: "hard_stop:payments", action: { type: "approve_plan", sessionId: "s-1" } });
    const result = create(item.id, { choice: "always_ask", shown: scopeOf({ actionType: "approve_plan", ruleId: "hard_stop:payments", reasonCodes: [] }) });
    expect(result.ok && result.description).toContain('the hard stop "payments"');
  });

  it("lets an always ask rule match a held merge as the app raises it today, without reason codes", () => {
    const item = ask();
    store({ reasonCodes: [] });
    refused(item.id, "reason_codes_not_allowed");
    const result = create(item.id, { choice: "always_ask", shown: scopeOf({ reasonCodes: [] }) });
    expect(result.ok).toBe(true);
    if (result.ok) matched(item.id, "ask", result.rule);
  });

  function refusesCreate(itemId: string, error: string, overrides: Partial<Parameters<typeof createRule>[0]> = {}) {
    const audit = listAutopilotAudit(PROJECT).length;
    expect(create(itemId, overrides)).toEqual({ ok: false, error });
    expect(listActiveDecisionRules(PROJECT)).toEqual([]);
    expect(listAutopilotAudit(PROJECT)).toHaveLength(audit);
  }

  it("refuses an id that is no question", () => {
    refusesCreate("dec-missing", "not_found");
  });

  it("refuses an item that is not a decision", () => {
    const item = heldMerge();
    patchRecord("attention_item", item.id, { kind: "info" });
    refusesCreate(item.id, "not_found");
  });

  it("refuses a choice that accepts", () => {
    refusesCreate(heldMerge().id, "invalid_choice", { choice: "accept" as DecisionRuleChoice });
  });

  it("refuses an inactive or unknown user", () => {
    const item = heldMerge();
    refusesCreate(item.id, "forbidden_user", { userId: "u-nobody" });
    deactivate("u-admin");
    refusesCreate(item.id, "forbidden_user");
  });

  it("refuses a normal member and a power user who is not a member", () => {
    const item = heldMerge();
    refusesCreate(item.id, "forbidden_policy", { userId: "u-standard" });
    removeFromProject("pm-2");
    refusesCreate(item.id, "forbidden_policy", { userId: "u-power" });
  });

  it("refuses an administrator who is not a member on a members-only question", () => {
    removeFromProject("pm-1");
    refusesCreate(heldMerge({}, { membersOnly: true }).id, "forbidden_answer");
  });

  it("refuses a reject rule for a kind or reason set no rule may turn down", () => {
    refusesCreate(heldMerge({ ruleId: "hard_stop:policy_change" }).id, "scope_not_allowed", { shown: scopeOf({ ruleId: "hard_stop:policy_change" }) });
    refusesCreate(ask().id, "scope_not_allowed", { shown: scopeOf({ reasonCodes: [] }) });
  });

  const dispatchShown = () => scopeOf({ actionType: "dispatch_tasks", ruleId: "task_dispatch", reasonCodes: [] });

  it("makes no dispatch reject rule from a question about a recorded change", () => {
    const id = task();
    refusesCreate(dispatch([id], { dedupeKey: `recorded_change:${id}` }).id, "scope_not_allowed", { shown: dispatchShown() });
  });

  it("makes no dispatch reject rule from a batch with a task marked to ask first", () => {
    const marked = task();
    patchImprovementTask(marked, { askBeforeStart: { reason: "ask first", categories: [] } });
    refusesCreate(dispatch([task(), marked]).id, "scope_not_allowed", { shown: dispatchShown() });
  });

  it("refuses a question whose reasons cannot be read", () => {
    const item = heldMerge({ reasonCodes: "protected_file" as unknown as string[] });
    refusesCreate(item.id, "scope_not_allowed", { choice: "always_ask" });
  });

  it.each([
    ["project", { projectId: "p-security-audit" }],
    ["action type", { actionType: "accept_work" as const }],
    ["rule", { ruleId: "plan_approval" }],
    ["reasons", { reasonCodes: ["owner_changes"] }],
    ["unreadable reasons", { reasonCodes: "protected_file" as unknown as string[] }],
    ["narrowing", { requireAllOwnersApproved: true }]
  ])("refuses a shown scope with another %s", (_name, difference) => {
    refusesCreate(heldMerge().id, "scope_mismatch", { shown: scopeOf(difference) });
  });

  it("refuses a narrowing flag changed from what was shown", () => {
    refusesCreate(heldMerge().id, "scope_mismatch", { shown: scopeOf({ requireAllOwnersApproved: true }), requireAllOwnersApproved: false });
  });

  function refusesRevoke(userId: string, error: string) {
    const rule = store();
    expect(revokeRule({ ruleId: rule.id, userId })).toEqual({ ok: false, error });
    expect(getDecisionRule(rule.id)).toEqual(rule);
  }

  it("refuses to revoke a rule that does not exist", () => {
    expect(revokeRule({ ruleId: "dr-99", userId: "u-admin" })).toEqual({ ok: false, error: "not_found" });
  });

  it("refuses an inactive user's revoke", () => {
    deactivate("u-admin");
    refusesRevoke("u-admin", "forbidden_user");
  });

  it("refuses a revoke by someone who may not change the policy", () => {
    refusesRevoke("u-standard", "forbidden_policy");
  });

  it("keeps the first revoker and time, and records one audit entry", () => {
    const rule = store();
    const first = revokeRule({ ruleId: rule.id, userId: "u-power" });
    expect(first).toMatchObject({ ok: true, rule: { revokedByUserId: "u-power", revokedReason: "person" } });
    const stored = getDecisionRule(rule.id);
    patchRecord("decision_rule", rule.id, { revokedAt: "2026-01-01T00:00:00.000Z" });
    const audit = listAutopilotAudit(PROJECT).length;
    expect(revokeRule({ ruleId: rule.id, userId: "u-admin" }).ok).toBe(true);
    expect(getDecisionRule(rule.id)).toEqual({ ...stored, revokedAt: "2026-01-01T00:00:00.000Z" });
    expect(listAutopilotAudit(PROJECT)).toHaveLength(audit);
  });
});

describe("decision rules and project deletion", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("revokes the project's rules, also when the code folder is kept, and no others", async () => {
    for (const name of ["RF_SOURCE_CODE_ROOT", "RF_RUNTIME_DATA_ROOT", "RF_USER_HOME_ROOT"]) {
      vi.stubEnv(name, makePassableTempDir("rf-rules-"));
    }
    const project = createProject({ name: "ruled", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" });
    const own = store({ projectId: project.id });
    const other = store();
    const result = await deleteProjectWithOptions({ projectId: project.id, actorUserId: "u-admin", projectNameConfirmation: "ruled", deleteRepositories: false });
    expect(result.ok).toBe(true);
    expect(getDecisionRule(own.id)).toMatchObject({ revokedReason: "project_deleted", revokedAt: expect.any(String) });
    expect(listActiveDecisionRules(project.id)).toEqual([]);
    expect(getDecisionRule(other.id)).toEqual(other);
  });
});

describe("decision rule storage", () => {
  it("upgrades an older database twice without changing a rule", () => {
    const rule = store();
    getDb().prepare("UPDATE metadata SET value = '31' WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    expect(getDecisionRule(rule.id)).toEqual(rule);
  });

  it("upgrades an empty database", () => {
    getDb().prepare("DELETE FROM records").run();
    getDb().prepare("DELETE FROM metadata WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    expect(listActiveDecisionRules(PROJECT)).toEqual([]);
  });

  it("treats the rules module as a protected file", () => {
    expect(diffHardStopPaths(["lib/autonomy/decision-rules.ts"])).toEqual(["lib/autonomy/decision-rules.ts"]);
  });
});

// A plan that adds answering has to change both tests below on purpose.
describe("nothing answers from a rule", () => {
  it("leaves a matching question open and unmarked", async () => {
    const rule = storeDispatch();
    const taskIds = [task()];
    const { item } = requestDecision({
      projectId: PROJECT,
      dedupeKey: `dispatch:${taskIds[0]}`,
      title: "Start work",
      question: "Start?",
      context: "c",
      options: [{ id: "reject", label: "Not these", description: "d" }],
      ruleId: "task_dispatch",
      action: { type: "dispatch_tasks", taskIds }
    });
    matched(item.id, "reject", rule);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stored = getAttentionItem(item.id)!;
    expect(stored.status).toBe("open");
    expect(stored.decision?.answer).toBeUndefined();
    expect(stored.decision).not.toHaveProperty("reasonCodes");
    expect(stored.decision).not.toHaveProperty("ownersAllApproved");
  });

  it("is imported by no app code", () => {
    const importsRules = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["'`][^"'`]*\/decision-rules(?:\.[jt]s)?["'`]/;
    const files = ["app", "components", "lib", "scripts"].flatMap((root) =>
      readdirSync(join(process.cwd(), root), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.(?:[cm]?[jt]sx?)$/.test(file))
        .map((file) => join(root, file))
    );
    expect(files).toContain(join("lib", "autonomy", "decision-rules.ts"));
    expect(importsRules.test('import { createRule } from "@/lib/autonomy/decision-rules";')).toBe(true);
    expect(files.filter((file) => importsRules.test(readFileSync(join(process.cwd(), file), "utf8")))).toEqual([]);
  });
});
