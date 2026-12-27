import { createHmac } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get(name: string) {
      const value = cookieStore.get(name);
      return value ? { name, value } : undefined;
    },
    set(name: string, value: string) {
      cookieStore.set(name, value);
    },
    delete(name: string) {
      cookieStore.delete(name);
    }
  }))
}));
vi.mock("@/lib/agent-host/update", () => ({ getAgentHostHealth: vi.fn(async () => undefined) }));

import { loginAction } from "@/app/(auth)/login/actions";
import AdminPage from "@/app/(workspace)/admin/page";
import { editUserRoleAction, inviteUserAction } from "@/app/(workspace)/admin/actions";
import { changePasswordAction } from "@/app/(workspace)/account/actions";
import { AutopilotActivity } from "@/components/autopilot-activity";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { getSessionUser, loginWithInternalOAuth, signSessionPayload } from "@/lib/auth";
import { createRule } from "@/lib/autonomy/decision-rules";
import { answerDecision, APPROVE_OPTION, canAnswerDecision, REJECT_OPTION, requestDecision } from "@/lib/autonomy/decisions";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { hasSpendAllowance } from "@/lib/autonomy/guards";
import { answeredSentence } from "@/lib/autonomy/labels";
import { autopilotActorUserId, canChangePolicy } from "@/lib/autonomy/policy-store";
import { getDb } from "@/lib/db/connection";
import {
  answerDecisionItem,
  appendAutopilotAudit,
  authenticateInternalUser,
  changeUserPassword,
  connectGithubForUser,
  connectGithubForUserOrg,
  createImprovementTaskFromPlaybook,
  createPlaybook,
  createPlaybookProposal,
  createSession,
  CURRENT_DATA_SCHEMA_VERSION,
  deactivateUser,
  deleteProjectWithOptions,
  ensureInterventionPolicy,
  getAttentionItem,
  getDataSchemaVersionForTests,
  getGithubAuthorization,
  getImprovementTask,
  getParentRepositoryByProjectId,
  getPlaybook,
  getSessionById,
  getUserById,
  hasProjectAccess,
  inviteUser,
  listActiveUsersWithDefaultPasswords,
  listAutopilotAudit,
  listPlaybookProposals,
  listProjectsForUser,
  listUsers,
  patchImprovementTask,
  pushSessionWork,
  runDataUpgrades,
  saveInterventionPolicy,
  setDecisionOutcome,
  setSessionPlan,
  transitionSessionStatus,
  updateUserRole,
  updatePlaybook
} from "@/lib/mock-db";
import { recordPublishCheck } from "@/lib/must-ask/publish";
import { createAuthorizationCode, exchangeAuthorizationCode, getUserFromAccessToken, introspectAccessToken, refreshAccessToken } from "@/lib/oauth";
import { SECURITY_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { approveProposal } from "@/lib/playbooks/proposals";
import { approveProposalAndSchedule, createPlaybookAndSchedule } from "@/lib/playbooks/service";
import type { PlaybookInput } from "@/lib/playbooks/validation";
import { restorePlaybookVersion } from "@/lib/playbooks/versions";
import type { AttentionItem, DecisionAction, Playbook, PlaybookChange, PlaybookTrigger, User } from "@/lib/types";
import { ask } from "@/lib/workflows/steps/generic";

import { makeFactoryProject, makePlaybook, playbookInput } from "./playbooks-helpers";

const FACTORY = "p-recursive-factory";
const OTHER_PROJECT = "p-recursive-core";
const OPERATOR = "u-operator";
const SECRET = "test-session-secret";
const operator = { id: OPERATOR };
const admin = { id: "u-admin" };

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
};
const redirectOf = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (caught: unknown) => caught
  );
  return controlFlowOutcome(error)?.redirectTo;
};

/** Writes an account as stored, past every function that guards it. */
function store(id: string, patch: Record<string, unknown>) {
  const stored = getDb().prepare("SELECT json FROM records WHERE type = 'user' AND id = ?").get(id) as { json: string };
  getDb().prepare("UPDATE records SET json = ? WHERE type = 'user' AND id = ?").run(JSON.stringify({ ...JSON.parse(stored.json), ...patch }), id);
}
const setVersion = (version: string) => getDb().prepare("UPDATE metadata SET value = ? WHERE key = 'data_schema_version'").run(version);
const recordsOf = (where: string) => getDb().prepare(`SELECT type, id, json FROM records WHERE ${where} ORDER BY type, id`).all();

/** A database from before v33: accounts have no kind and there is no operator. */
function backToV32() {
  getDb().prepare("DELETE FROM records WHERE type = 'user' AND id = ?").run(OPERATOR);
  getDb().prepare("DELETE FROM records WHERE type = 'project_member' AND json_extract(json, '$.userId') = ?").run(OPERATOR);
  for (const user of listUsers()) store(user.id, { kind: undefined });
  setVersion("32");
}

/** The factory's own project, with the operator as the upgrade of a live database makes it. */
function withFactory() {
  makeFactoryProject();
  backToV32();
  runDataUpgrades();
}

/** Makes an account a member of the factory's project; the app has no function for it. */
function join(userId: string) {
  const id = `pm-${userId}`;
  getDb()
    .prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('project_member', ?, ?, ?, ?)")
    .run(id, JSON.stringify({ id, projectId: FACTORY, userId }), "2026-12-25T00:00:00.000Z", "2026-12-25T00:00:00.000Z");
  expect(hasProjectAccess(userId, FACTORY)).toBe(true);
}

let keys = 0;
function decision(action: DecisionAction, options: Partial<Parameters<typeof requestDecision>[0]> = {}): AttentionItem {
  keys += 1;
  return requestDecision({
    projectId: FACTORY,
    dedupeKey: `kinds:${keys}`,
    title: "t",
    question: "q",
    context: "c",
    options: [APPROVE_OPTION, REJECT_OPTION],
    ruleId: "deploy",
    action,
    ...options
  }).item;
}
const record = (projectId = FACTORY) => decision({ type: "record_only", topic: "deploy" }, { projectId });
const answerAudit = (item: AttentionItem) => listAutopilotAudit(item.projectId).find((entry) => entry.kind === "decision_answered" && entry.refs?.decisionId === item.id);

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = SECRET;
});

describe("the data upgrade", () => {
  it("makes existing accounts people, changes nothing else of them, and adds the operator to the factory's project only", () => {
    makeFactoryProject();
    const before = listUsers().filter((user) => user.id !== OPERATOR);
    backToV32();
    expect(listUsers().every((user) => user.kind === undefined)).toBe(true);

    runDataUpgrades();

    expect(listUsers().filter((user) => user.id !== OPERATOR)).toEqual(before);
    expect(before.every((user) => user.kind === "person")).toBe(true);
    expect(getUserById(OPERATOR)).toMatchObject({ username: "operator", role: "standard", kind: "operator", active: true });
    expect(listProjectsForUser(OPERATOR).map((project) => project.id)).toEqual([FACTORY]);
  });

  it("leaves past answers and audit entries exactly as they are", () => {
    makeFactoryProject();
    const item = record();
    answerDecisionItem(item.id, { optionId: "approve", answeredByUserId: "u-admin", answeredAt: "2026-12-20T00:00:00.000Z" });
    recordAutopilotEvent({ projectId: FACTORY, actor: "u-admin", ruleId: "deploy", kind: "decision_answered", summary: "s", outcome: "o" });
    getDb().prepare("UPDATE records SET json = json_remove(json, '$.decision.answer.answeredByKind', '$.actorKind') WHERE type IN ('attention_item', 'autopilot_audit')").run();
    const past = recordsOf("type IN ('attention_item', 'autopilot_audit')");
    expect(past.length).toBeGreaterThan(1);
    backToV32();

    runDataUpgrades();

    expect(recordsOf("type IN ('attention_item', 'autopilot_audit')")).toEqual(past);
    expect(getAttentionItem(item.id)!.decision!.answer).not.toHaveProperty("answeredByKind");
  });

  it("is safe to run twice: a switched-off operator and a removed membership stay so", () => {
    withFactory();
    deactivateUser(OPERATOR);
    getDb().prepare("DELETE FROM records WHERE type = 'project_member' AND json_extract(json, '$.userId') = ?").run(OPERATOR);
    const before = recordsOf("1 = 1");
    setVersion("32");

    runDataUpgrades();

    expect(recordsOf("1 = 1")).toEqual(before);
    expect(getUserById(OPERATOR)!.active).toBe(false);
  });

  it("runs on an empty database, where the operator has no project", () => {
    getDb().prepare("DELETE FROM records").run();
    getDb().prepare("DELETE FROM metadata").run();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    expect(listUsers().map((user) => [user.id, user.kind])).toEqual([["u-admin", "person"], ["u-power", "person"], ["u-standard", "person"], [OPERATOR, "operator"]]);
    expect(listProjectsForUser(OPERATOR)).toEqual([]);
  });

  it("does not take the name of a person who is already called operator", () => {
    backToV32();
    const person = inviteUser("operator@example.com", "standard");
    expect(person.username).toBe("operator");
    runDataUpgrades();
    expect(getUserById(OPERATOR)!.username).toBe("operator1");
    expect(authenticateInternalUser("operator", "changeme")?.id).toBe(person.id);
  });
});

describe("nobody signs in as the operator", () => {
  const guesses = ["", "operator", "changeme", "admin", "power", "dev", " ", "undefined", "scrypt::"];

  it("accepts no password by name or address, and lists no default password", async () => {
    const { email, username, passwordHash } = getUserById(OPERATOR)!;
    for (const identifier of [username, username.toUpperCase(), email]) {
      for (const password of [...guesses, passwordHash]) {
        expect(authenticateInternalUser(identifier, password)).toBeUndefined();
        expect(await loginWithInternalOAuth(identifier, password)).toBeNull();
      }
    }
    expect(await redirectOf(loginAction(form({ identifier: username, password: "changeme" })))).toContain("/login");
    expect(cookieStore.size).toBe(0);
    expect(listActiveUsersWithDefaultPasswords().map((user) => user.id)).not.toContain(OPERATOR);
  });

  it("stores no password at all, so none would work even for a person's account", () => {
    store(OPERATOR, { kind: "person" });
    for (const password of guesses) {
      expect(authenticateInternalUser("operator", password)).toBeUndefined();
      expect(changeUserPassword({ userId: OPERATOR, currentPassword: password, newPassword: "correct-horse-battery" })).toEqual({ ok: false, error: "invalid_current_password" });
    }
  });

  it("refuses the right password when a password was stored for it", () => {
    store(OPERATOR, { passwordHash: getUserById("u-admin")!.passwordHash });
    expect(authenticateInternalUser("admin", "admin")?.id).toBe("u-admin");
    expect(authenticateInternalUser("operator", "admin")).toBeUndefined();
  });

  it("makes no login cookie for it", () => {
    const exp = Date.now() + 60_000;
    expect(signSessionPayload({ userId: "u-admin", exp, v: 1 })).toContain(".");
    expect(() => signSessionPayload({ userId: OPERATOR, exp, v: 1 })).toThrow("Only a person's account can sign in.");
  });

  it("does not accept a correctly signed cookie that names it", async () => {
    const cookieFor = (userId: string) => {
      const payload = Buffer.from(JSON.stringify({ userId, exp: Date.now() + 60_000, v: 1 })).toString("base64url");
      return `${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`;
    };
    cookieStore.set("rf_session", cookieFor("u-admin"));
    expect((await getSessionUser())?.id).toBe("u-admin");
    cookieStore.set("rf_session", cookieFor(OPERATOR));
    expect(await getSessionUser()).toBeNull();
  });

  const CLIENT = { clientId: "recursive-factory-web", redirectUri: "http://localhost:3000/auth/callback" };
  const codeFor = (userId: string) => createAuthorizationCode({ ...CLIENT, userId, scopes: ["projects:read"] });
  const giveToOperator = (type: string) => getDb().prepare("UPDATE oauth_records SET json = json_set(json, '$.userId', ?) WHERE type = ?").run(OPERATOR, type);

  it("exchanges no authorization code or refresh token for it", () => {
    expect(exchangeAuthorizationCode({ ...CLIENT, code: codeFor(OPERATOR) })).toMatchObject({ ok: false, error: "invalid_grant" });
    const tokens = exchangeAuthorizationCode({ ...CLIENT, code: codeFor("u-admin") });
    if (!tokens.ok) throw new Error("expected tokens for a person");
    giveToOperator("refresh_token");
    expect(refreshAccessToken({ clientId: CLIENT.clientId, refreshToken: tokens.value.refreshToken })).toMatchObject({ ok: false, error: "invalid_grant" });
  });

  it("does not accept an access token that names it", () => {
    const tokens = exchangeAuthorizationCode({ ...CLIENT, code: codeFor("u-admin") });
    if (!tokens.ok) throw new Error("expected tokens for a person");
    expect(getUserFromAccessToken(tokens.value.accessToken)?.id).toBe("u-admin");
    giveToOperator("access_token");
    expect(introspectAccessToken(tokens.value.accessToken)).toEqual({ active: false });
    expect(getUserFromAccessToken(tokens.value.accessToken)).toBeUndefined();
  });

  it("gets no password, role or kind from an invitation; that only switches it on again", async () => {
    const before = getUserById(OPERATOR)!;
    deactivateUser(OPERATOR);
    inviteUser(before.email, "admin");
    expect(getUserById(OPERATOR)).toEqual({ ...before, updatedAt: expect.any(String) });
    expect(authenticateInternalUser(before.email, "changeme")).toBeUndefined();
  });
});

describe("an account's kind and the operator's access cannot be edited", () => {
  const signIn = async (name: string) => expect(await loginWithInternalOAuth(name, name)).toBeTruthy();

  it("ignores a kind sent with the role, invite and password forms", async () => {
    await signIn("admin");
    await redirectOf(editUserRoleAction(form({ userId: "u-standard", role: "power_user", kind: "operator" })));
    expect(getUserById("u-standard")).toMatchObject({ role: "power_user", kind: "person" });
    await redirectOf(inviteUserAction(form({ email: "new@example.com", role: "standard", kind: "operator" })));
    expect(listUsers().find((user) => user.email === "new@example.com")).toMatchObject({ kind: "person" });
    await redirectOf(changePasswordAction(form({ currentPassword: "admin", newPassword: "correct-horse-battery", confirmPassword: "correct-horse-battery", kind: "operator" })));
    expect(authenticateInternalUser("admin", "correct-horse-battery")).toMatchObject({ kind: "person" });
  });

  it("does not change the operator's role, not even for an administrator", async () => {
    await signIn("admin");
    const before = getUserById(OPERATOR);
    // The whole address, with its error code, is in the redirect's digest.
    await expect(editUserRoleAction(form({ userId: OPERATOR, role: "admin", kind: "person" }))).rejects.toMatchObject({ digest: expect.stringContaining("error=invalid_role_update") });
    expect(updateUserRole(OPERATOR, "admin")).toBeUndefined();
    expect(getUserById(OPERATOR)).toEqual(before);
  });

  it("shows the kind in the list of users and offers no role change for the operator", async () => {
    await signIn("admin");
    const html = renderToStaticMarkup(await AdminPage({ searchParams: Promise.resolve({ tab: "userManagement", modal: "editUserRoleModal", editUserId: OPERATOR }) }));
    expect(html).toContain("Operator (an AI acting for the owner)");
    expect(html).toContain("editUserId=u-admin");
    expect(html).not.toContain(`editUserId=${OPERATOR}`);
    expect(html).not.toContain("Edit User Role");
  });
});

describe("who answered is recorded from the stored account", () => {
  beforeEach(withFactory);

  it.each([
    ["u-admin", "person"],
    [OPERATOR, "operator"]
  ])("records %s as %s in the answer and in the audit list", async (id, kind) => {
    const item = record();
    expect(await answerDecision({ itemId: item.id, user: { id }, optionId: "approve" })).toMatchObject({ ok: true, alreadyAnswered: false });
    expect(getAttentionItem(item.id)!.decision!.answer).toMatchObject({ answeredByUserId: id, answeredByKind: kind, outcome: expect.stringContaining("Noted") });
    expect(answerAudit(item)).toMatchObject({ actor: id, actorKind: kind });
  });

  it("records a delegate's account as a delegate", async () => {
    const delegate = inviteUser("delegate@t.invalid", "admin");
    store(delegate.id, { kind: "delegate" });
    const item = record();
    await answerDecision({ itemId: item.id, user: delegate, optionId: "approve" });
    expect(getAttentionItem(item.id)!.decision!.answer!.answeredByKind).toBe("delegate");
    expect(answerAudit(item)).toMatchObject({ actorKind: "delegate" });
  });

  it("ignores a kind, role and name the caller claims", async () => {
    const item = record();
    const claimed = { ...getUserById("u-admin")!, id: OPERATOR, kind: "person", role: "admin" } as User;
    await answerDecision({ itemId: item.id, user: claimed, optionId: "approve", answeredByKind: "person" } as Parameters<typeof answerDecision>[0]);
    expect(getAttentionItem(item.id)!.decision!.answer).toMatchObject({ answeredByUserId: OPERATOR, answeredByKind: "operator" });
    expect(answerAudit(item)).toMatchObject({ actor: OPERATOR, actorKind: "operator" });
  });

  it("overwrites a kind given to the store itself", () => {
    const item = record();
    const answer = { optionId: "approve", answeredByUserId: OPERATOR, answeredByKind: "person" as const, answeredAt: "2026-12-26T00:00:00.000Z" };
    expect(answerDecisionItem(item.id, answer)!.decision!.answer!.answeredByKind).toBe("operator");
    setDecisionOutcome(item.id, "done");
    expect(getAttentionItem(item.id)!.decision!.answer).toMatchObject({ answeredByKind: "operator", outcome: "done" });
    const entry = { projectId: FACTORY, actor: OPERATOR, actorKind: "person" as const, ruleId: "deploy", kind: "recorded" as const, summary: "s", outcome: "o" };
    expect(appendAutopilotAudit(entry).actorKind).toBe("operator");
  });

  it("records the app as the app, and an id without an account as unknown, never as a person", () => {
    const entry = { projectId: FACTORY, ruleId: "deploy", kind: "recorded" as const, summary: "s", outcome: "o" };
    expect(recordAutopilotEvent(entry).actorKind).toBe("app");
    expect(recordAutopilotEvent({ ...entry, actor: "u-gone" }).actorKind).toBe("unknown");
  });

  it("takes no answer from an account that does not exist or is switched off", async () => {
    const item = record();
    const forbidden = { ok: false, error: "forbidden" };
    expect(await answerDecision({ itemId: item.id, user: { id: "u-gone", role: "admin" }, optionId: "approve" })).toEqual(forbidden);
    deactivateUser(OPERATOR);
    expect(await answerDecision({ itemId: item.id, user: operator, optionId: "approve" })).toEqual(forbidden);
    expect(getAttentionItem(item.id)!.status).toBe("open");
  });
});

describe("what the operator can and cannot do", () => {
  beforeEach(withFactory);

  const answerable: DecisionAction[] = [
    { type: "approve_plan", sessionId: "s-1" },
    { type: "release_plan", sessionId: "s-1" },
    { type: "accept_work", sessionId: "s-1" },
    { type: "integration_review", sessionId: "s-1", tree: "t" },
    { type: "agent_question", sessionId: "s-1" },
    { type: "resume_session", sessionId: "s-1" },
    { type: "dispatch_tasks", taskIds: [] },
    { type: "close_task", taskId: "it-1", fixedByTaskId: "it-2" },
    { type: "apply_proposal", proposalId: "pp-1" },
    { type: "record_only", topic: "merge" },
    { type: "owners_review_dispute", runId: "wr-1" },
    { type: "workflow_step", runId: "wr-1", stepId: "merge" }
  ];
  const refused: DecisionAction[] = [
    { type: "policy_change", patch: { preset: "autonomous", overrides: { spend: { dailyUsd: 1000 } } }, requestedByUserId: "u-standard" },
    { type: "workflow_change", workflowId: "wf-1", version: 1, patch: {}, requestedByUserId: "u-admin" },
    { type: "tool_permission", sessionId: "s-1", runtimeSessionId: "rt-1", toolUseId: "tool", attempt: 1 }
  ];

  it.each(answerable.map((action) => [action.type, action] as const))("answers %s in its project and in no other", (_type, action) => {
    expect(canAnswerDecision(operator, decision(action))).toBe(true);
    expect(canAnswerDecision(operator, decision(action, { membersOnly: true }))).toBe(true);
    expect(hasProjectAccess(OPERATOR, OTHER_PROJECT)).toBe(false);
    expect(canAnswerDecision(operator, decision(action, { projectId: OTHER_PROJECT }))).toBe(false);
  });

  it.each(refused.map((action) => [action.type, action] as const))("cannot answer %s, whatever role the caller claims", async (_type, action) => {
    const item = decision(action);
    expect(canAnswerDecision({ id: OPERATOR, role: "admin" }, item)).toBe(false);
    expect(await answerDecision({ itemId: item.id, user: { id: OPERATOR, role: "admin" }, optionId: "approve" })).toEqual({ ok: false, error: "forbidden" });
    expect(getAttentionItem(item.id)!.status).toBe("open");
  });

  it("closes a task of its project's queue; an ordinary member still cannot", async () => {
    const task = createImprovementTaskFromPlaybook({ projectId: FACTORY, runId: "r", title: "Possibly fixed", detail: "d", recommendation: "r" })!;
    const fix = createImprovementTaskFromPlaybook({ projectId: FACTORY, runId: "r", title: "The other fix", detail: "e", recommendation: "r" })!;
    patchImprovementTask(fix.id, { status: "deployed" });
    patchImprovementTask(task.id, { suspectedFixedByTaskId: fix.id });
    const item = decision({ type: "close_task", taskId: task.id, fixedByTaskId: fix.id }, { options: [{ id: "close", label: "Close", description: "" }, { id: "keep", label: "Keep", description: "" }] });
    const member = decision({ type: "close_task", taskId: task.id, fixedByTaskId: fix.id }, { projectId: OTHER_PROJECT });
    expect(canAnswerDecision({ id: "u-standard" }, member)).toBe(false);
    expect(await answerDecision({ itemId: item.id, user: operator, optionId: "close" })).toMatchObject({ ok: true });
    expect(getImprovementTask(task.id)!.status).toBe("rejected");
  });

  it("changes no policy or spending limit, stores no decision rule and deletes no project", async () => {
    expect(canChangePolicy(getUserById(OPERATOR)!, FACTORY)).toBe(false);
    const shown = { projectId: FACTORY, actionType: "record_only" as const, ruleId: "deploy", reasonCodes: [], requireAllOwnersApproved: false };
    expect(createRule({ itemId: record().id, userId: OPERATOR, choice: "always_ask", shown })).toEqual({ ok: false, error: "forbidden_policy" });
    expect(await deleteProjectWithOptions({ projectId: FACTORY, actorUserId: OPERATOR, projectNameConfirmation: "Recursive Factory", deleteRepositories: false } as Parameters<typeof deleteProjectWithOptions>[0])).toMatchObject({ ok: false, error: "forbidden_role" });
  });
});

describe("spending is for people only", () => {
  beforeEach(withFactory);

  const forbidden = { ok: false, error: "forbidden" };
  const task = () => createImprovementTaskFromPlaybook({ projectId: FACTORY, runId: "r", title: "Costly work", detail: "d", recommendation: "r" })!;
  const allowIt = [{ id: "approve", label: "Allow it", description: "" }, { id: "reject", label: "Not now", description: "" }];
  /** An ordinary member who is a person: the same role and membership as the operator, so only the kind differs. */
  function member(): User {
    const user = inviteUser("member@t.invalid", "standard");
    join(user.id);
    return user;
  }
  function proposal(change: PlaybookChange, trigger: PlaybookTrigger = { kind: "manual" }) {
    const playbook = makePlaybook({ projectId: FACTORY, trigger });
    return createPlaybookProposal({
      playbookId: playbook.id,
      sourceRunId: "r",
      change,
      rationale: "why",
      grade: { impact: 3, evidence: 3, risk: 1, effort: 1, priority: 70 },
      description: "d",
      proposedChange: "c"
    })!.proposal;
  }
  const budget = (maxBudgetUsd: number, maxTurns = 5, timeoutMinutes = 5): PlaybookChange => ({ field: "budget", value: { maxBudgetUsd, maxTurns, timeoutMinutes } });
  const schedule = (value: PlaybookTrigger): PlaybookChange => ({ field: "schedule", value });
  const applying = (change: PlaybookChange, trigger?: PlaybookTrigger) => decision({ type: "apply_proposal", proposalId: proposal(change, trigger).id }, { ruleId: "playbook_proposal_apply" });

  it.each(["approve", "reject"])("refuses the operator's %s to starting work over the budget, and keeps the question for the owner", async (optionId) => {
    const work = task();
    const item = decision({ type: "dispatch_tasks", taskIds: [work.id] }, { ruleId: "spend", options: allowIt });
    const audit = listAutopilotAudit(FACTORY).length;

    expect(await answerDecision({ itemId: item.id, user: { id: OPERATOR, role: "admin" }, optionId })).toEqual(forbidden);

    expect(getAttentionItem(item.id)).toEqual(item);
    expect(item.status).toBe("open");
    expect(getImprovementTask(work.id)).toEqual(work);
    expect(listAutopilotAudit(FACTORY)).toHaveLength(audit);
    expect(canAnswerDecision(admin, item)).toBe(true);
    expect(canAnswerDecision(member(), item)).toBe(true);
    expect(await answerDecision({ itemId: item.id, user: admin, optionId: "reject" })).toMatchObject({ ok: true, alreadyAnswered: false });
    expect(getImprovementTask(work.id)).toMatchObject({ holdReason: "spend" });
  });

  it.each(["retry", "later", "stop"])("refuses the operator's %s to resuming work over the budget", async (optionId) => {
    const session = createSession({ projectId: FACTORY, userId: "u-admin", initialPrompt: "Do it" });
    setSessionPlan(session.id, "Steps:\n1. Do it");
    transitionSessionStatus(session.id, "executing");
    const options = ["retry", "later", "stop"].map((id) => ({ id, label: id, description: "" }));
    const item = decision({ type: "resume_session", sessionId: session.id }, { ruleId: "spend", options });

    expect(await answerDecision({ itemId: item.id, user: operator, optionId })).toEqual(forbidden);

    expect(getAttentionItem(item.id)!.status).toBe("open");
    expect(getSessionById(session.id)!.status).toBe("executing");
    expect(hasSpendAllowance(session.id)).toBe(false);
    expect(await answerDecision({ itemId: item.id, user: member(), optionId: "later" })).toMatchObject({ ok: true });
  });

  it.each([
    ["money", budget(0.6)],
    ["turns", budget(0.5, 6)],
    ["time", budget(0.1, 1, 6)],
    ["a manual playbook on a frequent schedule", schedule({ kind: "cron", cron: "0 * * * *" })],
    ["a model", { field: "model", value: "claude-opus-5-6" } as PlaybookChange],
    ["more effort", { field: "effort", value: "high" } as PlaybookChange]
  ])("refuses the operator's answer to a playbook change that costs more (%s)", async (_what, change) => {
    const item = applying(change);
    for (const optionId of ["approve", "reject"]) {
      expect(await answerDecision({ itemId: item.id, user: operator, optionId, text: "no" })).toEqual(forbidden);
    }
    expect(getAttentionItem(item.id)!.status).toBe("open");
    expect(listPlaybookProposals({ projectId: FACTORY, status: "pending" })).toHaveLength(1);
    expect(await answerDecision({ itemId: item.id, user: member(), optionId: "approve" })).toMatchObject({ ok: true, outcome: "Applied as a new playbook version." });
  });

  it.each([
    ["other instructions", { field: "instructions", value: "Be briefer." } as PlaybookChange],
    ["a smaller budget", budget(0.4, 4, 4)],
    ["a schedule that runs less often", schedule({ kind: "cron", cron: "0 6 * * 1" }), { kind: "cron", cron: "0 6 * * *" } as PlaybookTrigger]
  ])("lets the operator apply %s", async (_what, change, trigger?: PlaybookTrigger) => {
    const item = applying(change, trigger);
    expect(await answerDecision({ itemId: item.id, user: operator, optionId: "approve" })).toMatchObject({ ok: true, outcome: "Applied as a new playbook version." });
  });

  it.each([
    ["budget", budget(0.6)],
    ["schedule", schedule({ kind: "cron", cron: "0 * * * *" })],
    ["model", { field: "model", value: "claude-opus-5-6" } as PlaybookChange],
    ["effort", { field: "effort", value: "high" } as PlaybookChange]
  ])("refuses a raise the operator or the app applies, but not a person's (%s)", (_what, change) => {
    const { id } = proposal(change);
    const refused = { ok: false, error: "Only a person can make a playbook cost more." };
    expect(approveProposal(id, OPERATOR, "answered")).toEqual(refused);
    // The autopilot acts under a person's account; a caller that does not say who decided counts as automatic.
    expect(approveProposal(id, "u-admin", "automatic")).toEqual(refused);
    expect(approveProposalAndSchedule(id, "u-admin")).toEqual(refused);
    expect(listPlaybookProposals({ projectId: FACTORY, status: "pending" }).map((entry) => entry.id)).toEqual([id]);
    expect(approveProposal(id, "u-admin", "answered")).toMatchObject({ ok: true });
  });

  it("refuses a policy change from an account that is not a person's, whatever its role", () => {
    const delegate = inviteUser("delegate@t.invalid", "admin");
    const item = decision({ type: "policy_change", patch: { preset: "autonomous", overrides: { spend: { dailyUsd: 1000 } } }, requestedByUserId: "u-standard" });
    expect(canAnswerDecision(delegate, item)).toBe(true);
    store(delegate.id, { kind: "delegate" });
    expect(canAnswerDecision(delegate, item)).toBe(false);
  });
});

describe.each(["operator", "delegate"] as const)("a playbook saved by the %s", (kind) => {
  beforeEach(withFactory);

  const REFUSED = { ok: false, errors: ["Only a person can make a playbook cost more."] };
  const author = () => {
    if (kind === "operator") return OPERATOR;
    const { id } = inviteUser("delegate@t.invalid", "admin");
    store(id, { kind });
    return id;
  };
  const standard = { maxBudgetUsd: 0.5, maxTurns: 10, timeoutMinutes: 10 };
  const daily: PlaybookTrigger = { kind: "cron", cron: "0 3 * * *" };
  const hourly: PlaybookTrigger = { kind: "cron", cron: "0 * * * *" };
  const input = (overrides: Partial<PlaybookInput> = {}) => playbookInput({ projectId: FACTORY, name: "New one", enabled: false, budget: standard, ...overrides });
  const saved = (overrides: Partial<PlaybookInput> = {}) => makePlaybook(input({ name: "Saved one", ...overrides }));
  const save = (playbook: Playbook, overrides: Partial<PlaybookInput>, by = author()) => {
    const { projectId: _projectId, ...fields } = { ...playbook, ...overrides };
    void _projectId;
    return updatePlaybook(playbook.id, fields, { author: by });
  };
  const owner = { owner: true, ownedPaths: ["docs/new-owner/**"] };

  const DEARER: Array<[string, Partial<PlaybookInput>]> = [
    ["a budget", { budget: { ...standard, maxBudgetUsd: 0.51 } }],
    ["a turn limit", { budget: { ...standard, maxTurns: 11 } }],
    ["a time limit", { budget: { ...standard, timeoutMinutes: 11 } }],
    ["a schedule", { trigger: daily }]
  ];

  it.each([...DEARER, ["a budget, as an owner", { ...owner, budget: { ...standard, maxBudgetUsd: 1.5 } }]] as typeof DEARER)("cannot be created with %s above the default", (_what, patch) => {
    expect(createPlaybook(input(patch), { author: author() })).toEqual(REFUSED);
    expect(createPlaybookAndSchedule(input(patch), { author: author() })).toEqual(REFUSED);
    expect(createPlaybook(input(patch), { author: "u-admin" })).toMatchObject({ ok: true });
  });

  it("can be created with the defaults, as an owner too, and cannot choose a model or effort", () => {
    expect(createPlaybook(input(), { author: author() })).toMatchObject({ ok: true });
    expect(createPlaybook(input({ name: "An owner", ...owner }), { author: OPERATOR })).toMatchObject({ ok: true });
    for (const patch of [{ model: "claude-opus-5-6" }, { effort: "low" as const }]) {
      expect(createPlaybook(input(patch), { author: OPERATOR })).toEqual({ ok: false, errors: ["Only a person can change a model or effort."] });
    }
  });

  it("is measured by its template when it has one", () => {
    const { templateKey, model: _model, effort: _effort, ...fields } = SECURITY_TEMPLATE;
    void [_model, _effort];
    const other = { ...fields, projectId: FACTORY, enabled: false, ownedPaths: ["docs/other-owner/**"], reviewPaths: [], supervises: undefined };
    const by = author();
    expect(createPlaybook({ ...other, budget: { ...fields.budget, maxTurns: fields.budget.maxTurns + 1 } }, { author: by, templateKey })).toEqual(REFUSED);
    expect(createPlaybook(other, { author: by })).toEqual(REFUSED);
    expect(createPlaybook(other, { author: by, templateKey })).toMatchObject({ ok: true });
  });

  it.each(DEARER)("cannot be changed to %s above what it has", (_what, patch) => {
    const playbook = saved();
    expect(save(playbook, patch)).toEqual(REFUSED);
    expect(getPlaybook(playbook.id)).toEqual(playbook);
    expect(save(playbook, patch, "u-admin")).toMatchObject({ ok: true });
  });

  it("cannot get a more frequent schedule or have its schedule switched on, but can get cheaper", () => {
    const playbook = saved({ trigger: daily });
    const by = author();
    expect(save(playbook, { trigger: hourly }, by)).toEqual(REFUSED);
    expect(save(playbook, { enabled: true }, by)).toEqual(REFUSED);
    expect(save(playbook, { trigger: { kind: "manual" }, enabled: true, budget: { maxBudgetUsd: 0.4, maxTurns: 5, timeoutMinutes: 5 } }, by)).toMatchObject({ ok: true });
  });

  it("cannot join the owners' review with limits a person raised for something else", () => {
    const raised = saved({ budget: { ...standard, maxBudgetUsd: 5 } });
    const by = author();
    expect(save(raised, { description: "Other words." }, by)).toMatchObject({ ok: true });
    expect(save(raised, owner, by)).toEqual(REFUSED);
    expect(save(raised, { owner: true, reviewPaths: ["app/new/**"] }, by)).toEqual(REFUSED);
    expect(save(raised, { ...owner, budget: standard }, by)).toMatchObject({ ok: true });
    // An owner of review paths only is not in the owners' review yet.
    const watching = saved({ name: "Watching", owner: true, reviewPaths: ["app/watched/**"], budget: { ...standard, maxBudgetUsd: 5 } });
    expect(save(watching, { ownedPaths: ["docs/watched/**"] }, by)).toEqual(REFUSED);
  });

  it("does not get an older version's higher limits or schedule back", () => {
    const playbook = saved({ trigger: hourly, budget: { ...standard, maxBudgetUsd: 2 } });
    expect(save(playbook, { trigger: daily, budget: standard }, "u-admin")).toMatchObject({ ok: true });
    expect(restorePlaybookVersion(playbook.id, 1, author())).toEqual(REFUSED);
    expect(getPlaybook(playbook.id)).toMatchObject({ trigger: daily, budget: standard });
    expect(restorePlaybookVersion(playbook.id, 1, "u-admin")).toMatchObject({ ok: true });
  });
});

describe("work the operator accepts is still published", () => {
  beforeEach(withFactory);

  const TOKEN = "connection-of-the-owner";
  const org = () => getParentRepositoryByProjectId(FACTORY)!.githubOrg;
  const pushed = () => vi.fn(() => ({ ok: true as const, value: { pushed: true as const, branch: "rf/work", commits: 1 } }));
  const connections = () => recordsOf("type IN ('github_authorization', 'github_org')");
  function executing(projectId = FACTORY) {
    const session = createSession({ projectId, userId: "u-admin", initialPrompt: "Do it" });
    setSessionPlan(session.id, "Steps:\n1. Do it");
    transitionSessionStatus(session.id, "executing");
    // The app's check before a push (lib/must-ask/publish.ts): nothing in this work is published unasked.
    recordPublishCheck(session.id, { commit: "c".repeat(40), from: "b".repeat(40), effects: [] });
    return session.id;
  }

  it("pushes with the project's connection, names the operator, and gives it no connection", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: org(), accessToken: TOKEN });
    const before = connections();
    const sessionId = executing();
    const item = decision({ type: "accept_work", sessionId }, { options: [{ id: "accept", label: "Accept", description: "" }] });

    expect(await answerDecision({ itemId: item.id, user: operator, optionId: "accept" })).toMatchObject({ ok: true });

    expect(getSessionById(sessionId)).toMatchObject({ status: "completed", branchPush: { status: "pushed" } });
    expect(answerAudit(item)).toMatchObject({ actor: OPERATOR, actorKind: "operator" });
    expect(connections()).toEqual(before);
    expect(getGithubAuthorization(OPERATOR, org())).toBeUndefined();
    const written = JSON.stringify([getSessionById(sessionId), getAttentionItem(item.id), listAutopilotAudit(FACTORY)]);
    expect(written).not.toContain(TOKEN);

    const push = pushed();
    pushSessionWork(sessionId, OPERATOR, push);
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ accessToken: TOKEN, projectId: FACTORY }));
  });

  it("does not push for a project the operator is not a member of", () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: getParentRepositoryByProjectId(OTHER_PROJECT)!.githubOrg, accessToken: TOKEN });
    const push = pushed();
    expect(pushSessionWork(executing(OTHER_PROJECT), OPERATOR, push)).toMatchObject({
      status: "skipped",
      reason: "no_github_connection",
      message: "Not pushed: the account that accepted this has no GitHub connection and may not use another here."
    });
    expect(push).not.toHaveBeenCalled();
  });

  /** The last person to save the policy, as the acting account of the project. */
  const policyBy = (userId: string) => saveInterventionPolicy({ ...ensureInterventionPolicy(FACTORY), actingUserId: userId, updatedByUserId: userId });

  it("names the administrators whose connection was missing", () => {
    const skipped = (looked: string) => ({ status: "skipped", message: `Not pushed: no active administrator has a GitHub connection for ${org()}${looked}.` });
    expect(pushSessionWork(executing(), OPERATOR, pushed())).toMatchObject(skipped(" (looked at: admin)"));
    const other = inviteUser("boss@t.invalid", "admin");
    policyBy(other.id);
    expect(pushSessionWork(executing(), OPERATOR, pushed())).toMatchObject(skipped(" (looked at: boss, admin)"));
    deactivateUser(other.id);
    deactivateUser("u-admin");
    expect(pushSessionWork(executing(), OPERATOR, pushed())).toMatchObject(skipped(""));
  });

  it("uses another administrator's connection when the one the policy names has none", () => {
    policyBy(inviteUser("boss@t.invalid", "admin").id);
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: org(), accessToken: TOKEN });
    const push = pushed();
    expect(pushSessionWork(executing(), OPERATOR, push)).toMatchObject({ status: "pushed" });
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ accessToken: TOKEN }));
  });

  it("never uses a member's connection who is not an administrator, though the app's own push does", () => {
    join("u-power");
    policyBy("u-power");
    connectGithubForUserOrg({ userId: "u-power", githubOrg: org(), accessToken: TOKEN });
    const push = pushed();
    expect(pushSessionWork(executing(), OPERATOR, push)).toMatchObject({ status: "skipped" });
    expect(push).not.toHaveBeenCalled();

    expect(autopilotActorUserId(FACTORY)).toBe("u-power");
    expect(pushSessionWork(executing(), autopilotActorUserId(FACTORY)!, push)).toMatchObject({ status: "pushed" });
  });

  it("never uses the connection of an administrator who is switched off", () => {
    const other = inviteUser("boss@t.invalid", "admin");
    policyBy(other.id);
    connectGithubForUserOrg({ userId: other.id, githubOrg: org(), accessToken: TOKEN });
    const push = pushed();
    expect(pushSessionWork(executing(), OPERATOR, push)).toMatchObject({ status: "pushed" });
    push.mockClear();
    deactivateUser(other.id);
    expect(pushSessionWork(executing(), OPERATOR, push)).toMatchObject({ status: "skipped" });
    expect(push).not.toHaveBeenCalled();
  });

  it("acts itself only as someone the policy names who is a member or an administrator, else as an administrator", () => {
    policyBy("u-power");
    expect(hasProjectAccess("u-power", FACTORY)).toBe(false);
    expect(autopilotActorUserId(FACTORY)).toBe("u-admin");
    join("u-power");
    expect(autopilotActorUserId(FACTORY)).toBe("u-power");
    policyBy("u-admin");
    deactivateUser("u-admin");
    expect(autopilotActorUserId(FACTORY)).toBeUndefined();
  });

  it("keeps the app's own acceptances pushing with the owner's connection, though someone outside saved the policy", () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: org(), accessToken: TOKEN });
    policyBy("u-power");
    const push = pushed();
    expect(pushSessionWork(executing(), autopilotActorUserId(FACTORY)!, push)).toMatchObject({ status: "pushed" });
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ accessToken: TOKEN }));
  });

  it("does not lend the project's connection to a person without one, though a member", () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: org(), accessToken: TOKEN });
    getDb()
      .prepare("UPDATE records SET json = json_set(json, '$.userId', 'u-power') WHERE type = 'project_member' AND json_extract(json, '$.userId') = ? AND json_extract(json, '$.projectId') = ?")
      .run(OPERATOR, FACTORY);
    expect(hasProjectAccess("u-power", FACTORY)).toBe(true);
    const push = pushed();
    expect(pushSessionWork(executing(), "u-power", push)).toMatchObject({ status: "skipped", message: `Not pushed: your account has no GitHub connection for ${org()}.` });
    expect(push).not.toHaveBeenCalled();
  });

  it("refuses to store a connection for the operator", () => {
    expect(() => connectGithubForUserOrg({ userId: OPERATOR, githubOrg: org(), accessToken: TOKEN })).toThrow("Only a person's account can hold a GitHub connection.");
    expect(() => connectGithubForUser({ userId: OPERATOR, organizations: [org()], accessToken: TOKEN })).toThrow();
    expect(connections()).toEqual([]);
  });

  it("never picks the operator as the account the app acts as", () => {
    saveInterventionPolicy({ ...ensureInterventionPolicy(FACTORY), actingUserId: OPERATOR, updatedByUserId: OPERATOR });
    expect(autopilotActorUserId(FACTORY)).toBe("u-admin");
  });
});

describe("the screens say who answered", () => {
  const entry = { id: "au-1", projectId: FACTORY, ruleId: "deploy", kind: "decision_answered" as const, summary: "Deployed", outcome: "noted", createdAt: "2026-12-26T10:00:00.000Z" };
  const users = new Map([["u-admin", "admin"], [OPERATOR, "operator"]]);
  const show = (patch: Partial<Parameters<typeof AutopilotActivity>[0]["entries"][0]>) => renderToStaticMarkup(<AutopilotActivity users={users} entries={[{ ...entry, actor: "u-admin", ...patch }]} />).replaceAll("&#x27;", "'");

  it("names a person, the operator and a delegate in plain words", () => {
    const person = show({ actorKind: "person" });
    expect(person).toContain("A person decided");
    expect(person).toContain("admin (a person)");
    const byOperator = show({ actor: OPERATOR, actorKind: "operator" });
    expect(byOperator).toContain("The operator decided");
    expect(byOperator).toContain("operator (the operator, an AI acting for the owner)");
    expect(byOperator).not.toContain("person");
    expect(show({ actorKind: "delegate" })).toContain("The app's assistant decided");
  });

  it("says that an older entry does not tell, and guesses nothing", () => {
    const html = show({});
    expect(html).toContain("recorded before the app tracked whether a person or the operator acted");
    expect(html).not.toContain("A person decided");
    expect(html).not.toContain("You decided");
    expect(html).not.toContain("The operator decided");
  });

  it("does the same in sentences about an answer", () => {
    expect(answeredSentence({ answeredByKind: "person" }, "approved this plan")).toBe("A person approved this plan.");
    expect(answeredSentence({ answeredByKind: "operator" }, "approved this plan")).toBe("The operator approved this plan.");
    expect(answeredSentence({ answeredByKind: "delegate" }, "approved this plan")).toBe("The app's assistant approved this plan.");
    expect(answeredSentence({}, "approved this plan")).toBe("Someone approved this plan (answered before the app recorded who answers).");
  });

  it.each([
    ["merge", "merged the work"],
    ["deploy", "deployed it"]
  ])("does the same in a workflow's %s step", async (topic, did) => {
    withFactory();
    const say = async (user: { id: string }) => {
      const item = decision({ type: "workflow_step", runId: "wr-1", stepId: "merge" }, { options: [{ id: "done", label: "Merged", description: "" }] });
      await answerDecision({ itemId: item.id, user, optionId: "done" });
      return ask({ run: {}, step: { params: { topic } }, state: { ref: { decisionId: item.id } } } as unknown as Parameters<typeof ask>[0]);
    };
    expect(await say(admin)).toMatchObject({ summary: `A person ${did}.` });
    expect(await say(operator)).toMatchObject({ summary: `The operator ${did}.` });
  });
});
