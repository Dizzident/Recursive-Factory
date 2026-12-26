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
  getSessionById,
  getUserById,
  hasProjectAccess,
  inviteUser,
  listActiveUsersWithDefaultPasswords,
  listAutopilotAudit,
  listProjectsForUser,
  listUsers,
  patchImprovementTask,
  pushSessionWork,
  runDataUpgrades,
  saveInterventionPolicy,
  setDecisionOutcome,
  setSessionPlan,
  transitionSessionStatus,
  updateUserRole
} from "@/lib/mock-db";
import { createAuthorizationCode, exchangeAuthorizationCode, getUserFromAccessToken, introspectAccessToken, refreshAccessToken } from "@/lib/oauth";
import type { AttentionItem, DecisionAction, User } from "@/lib/types";
import { ask } from "@/lib/workflows/steps/generic";

import { makeFactoryProject } from "./playbooks-helpers";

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
    expect(pushSessionWork(executing(OTHER_PROJECT), OPERATOR, push)).toMatchObject({ status: "skipped", reason: "no_github_connection" });
    expect(push).not.toHaveBeenCalled();
  });

  it("says that the project has no connection when there is none", () => {
    expect(pushSessionWork(executing(), OPERATOR, pushed())).toMatchObject({ status: "skipped", message: `Not pushed: the project has no GitHub connection for ${org()}.` });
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

  it("does the same in a workflow's merge step", async () => {
    withFactory();
    const say = async (user: { id: string }) => {
      const item = decision({ type: "workflow_step", runId: "wr-1", stepId: "merge" }, { options: [{ id: "done", label: "Merged", description: "" }] });
      await answerDecision({ itemId: item.id, user, optionId: "done" });
      return ask({ run: {}, step: { params: { topic: "merge" } }, state: { ref: { decisionId: item.id } } } as unknown as Parameters<typeof ask>[0]);
    };
    expect(await say(admin)).toMatchObject({ summary: "A person merged the work." });
    expect(await say(operator)).toMatchObject({ summary: "The operator merged the work." });
  });
});
