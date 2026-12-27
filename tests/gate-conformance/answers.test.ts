/**
 * A person's answers and settings: the question is raised by the real gate, answered through `answerDecision`, and the
 * effect is read from what the app stored or started. Settings go through the pages' own server actions. Faked: every
 * Claude run and the start of the agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
const agentStart = vi.hoisted(() => vi.fn(async (input: { sessionId: string; message?: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false })));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
// An answered budget question goes on to the planner: here it finds no Claude.
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: agentStart }));

import { savePolicyAction } from "@/app/(workspace)/projects/[projectId]/autonomy/actions";
import { saveWorkflowGraphAction, saveWorkflowSettingsAction } from "@/app/(workspace)/projects/[projectId]/workflows/actions";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { answerDecision } from "@/lib/autonomy/decisions";
import { dispatchProject } from "@/lib/autonomy/dispatcher";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { getDb } from "@/lib/db/connection";
import { runIntegration } from "@/lib/integration";
import { mayGoToMain, raiseMainDoorQuestions, setGitHubMainForTests } from "@/lib/must-ask/main-door";
import { createImprovementTaskFromPlaybook, getImprovementTask, getSessionById, hasProjectAccess, listAttentionItems, recordClaudeUsage, setProjectMaxParallelSessions, setSessionPlan, updateUserRole } from "@/lib/mock-db";
import { transitionSession } from "@/lib/session-lifecycle";
import type { AttentionItem, UserRole } from "@/lib/types";
import { changeWorkflow } from "@/lib/workflows/editing";
import { getDefinition } from "@/lib/workflows/store";
import { CHANGE_DELIVERY } from "@/lib/workflows/templates";
import type { StepDefinition } from "@/lib/workflows/types";
import { PROJECT, setPolicy } from "../autonomy-helpers";
import { ANSWER_SCENARIOS, SETTINGS_SCENARIOS, STALE_SCENARIOS } from "./answers.scenarios";
import type { Account, Question, SettingsScenario, StaleScenario, WorkflowEdit } from "./answers.scenarios";
import { compared } from "./outcomes";
import type { Observed } from "./outcomes";
import { fakeOwners } from "./owners";
import { admitOperator, commit, finishedSession, freshProject, githubMainIsMainTip, handOver, integrationTip, mainTip, moveIntegration, repository, runner } from "./repository";

const ACCOUNTS: Record<Account, { id: string; role: UserRole }> = {
  "an administrator": { id: "u-admin", role: "admin" },
  "a power user of the project": { id: "u-power", role: "power_user" },
  "a member of the project": { id: "u-standard", role: "standard" },
  "the operator": { id: "u-operator", role: "standard" },
  "a power user of another project": { id: "u-elsewhere", role: "power_user" },
  "a signed-in user of no project": { id: "u-nobody", role: "standard" },
  "the administrator who asked for it": { id: "u-admin", role: "admin" }
};
/** The workflow question is raised by the only administrator of the demo data, so somebody else is made one as well. */
const SECOND_ADMIN = { id: "u-power", role: "admin" as const };

const delivery = () => getDefinition(PROJECT, CHANGE_DELIVERY)!;
const questions = () => listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision);

interface Raised {
  item: AttentionItem;
  yes: string;
  no: string;
  /** Whether a yes had its effect. */
  took: () => boolean | Promise<boolean>;
  sessionId?: string;
}

const CAPS = "lib/autonomy/guards.ts";
const cap = (usd: number) => ({ [CAPS]: `export const DAILY_CAP_USD = ${usd};\n` });

async function finishedWith(files: Record<string, string>, before: Record<string, string> = {}) {
  repository(before);
  const session = finishedSession({ files });
  await evaluateFinishedSession(session.id, { runner: runner(), owner: { oneShot: fakeOwners().oneShot, gitMode: "real" }, startAgent: agentStart as never, gitMode: "real" });
  return session.id;
}

const routine = async () => ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Rotate the API key the app uses"], newRepositories: [], filesToModify: 1, changedPaths: [], testSuites: 1, assumptions: [] }) }) as never;

async function dispatchOne() {
  const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "r-1", title: "Tidy a helper", detail: "It is untidy.", recommendation: "Tidy it", priority: 80 })!;
  await dispatchProject(PROJECT, { planRunner: routine, startAgent: agentStart as never, owner: { oneShot: fakeOwners().oneShot, repoRoot: "/nonexistent" } });
  return task.id;
}

/** Lets the real gate raise the question. */
async function raise(question: Question): Promise<Raised> {
  freshProject();
  const only = (): AttentionItem => {
    expect(questions()).toHaveLength(1);
    return questions()[0];
  };
  if (question === "a plan with a hard stop") {
    const taskId = await dispatchOne();
    const sessionId = getImprovementTask(taskId)!.dispatchSessionId!;
    return { item: only(), yes: "approve", no: "reject", sessionId, took: () => agentStart.mock.calls.some(([input]) => input.sessionId === sessionId) };
  }
  if (question === "work that would go over the spend cap") {
    setPolicy("balanced", { spend: { dailyUsd: 20, monthlyUsd: 200 } });
    recordClaudeUsage({ projectId: PROJECT, source: "other", costUsd: 19 });
    const taskId = await dispatchOne();
    return { item: only(), yes: "approve", no: "reject", took: () => Boolean(getImprovementTask(taskId)!.spendApprovedAt) };
  }
  if (question === "finished work an owner escalated") {
    repository({});
    const session = finishedSession({ files: { "lib/auth/session.ts": "export const sessionHours = 4;\n" } });
    await evaluateFinishedSession(session.id, { runner: runner(), owner: { oneShot: fakeOwners({ security: "escalates" }).oneShot, gitMode: "real" }, startAgent: agentStart as never, gitMode: "real" });
    return { item: only(), yes: "accept", no: "stop", sessionId: session.id, took: () => getSessionById(session.id)!.status === "completed" };
  }
  if (question === "combined work that raises the spend cap" || question === "combined work whose spend cap was raised after acceptance" || question === "combined work that changes a protected file") {
    const later = question === "combined work whose spend cap was raised after acceptance";
    const files: Record<string, string> = question === "combined work that changes a protected file" ? { "lib/autonomy/policy.ts": "export const ask = true;\n" } : later ? { "lib/a.ts": "export const a = 2;\n" } : cap(2000);
    const sessionId = await finishedWith(files, cap(20));
    // Finished work does not ask about it: the door to main does.
    expect(getSessionById(sessionId)!.status).toBe("completed");
    if (later) commit(getSessionById(sessionId)!.worktreePath!, cap(2000));
    handOver();
    await runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: fakeOwners().oneShot }, startAgent: agentStart as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
    expect(getSessionById(sessionId)!.integrationState!.status).toBe("merged");
    const tip = integrationTip()!;
    const door = async () => (await mayGoToMain({ projectId: PROJECT, commit: tip, main: mainTip() }, { mode: "real" })).allowed;
    expect(await door()).toBe(false);
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    return { item: only(), yes: "allow", no: "revert", sessionId, took: door };
  }
  if (question === "a held merge") {
    setProjectMaxParallelSessions(PROJECT, 2);
    const sessionId = await finishedWith({ "lib/auth/session.ts": "export const sessionHours = 4;\n" });
    moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
    const merge = () => runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: fakeOwners({ security: "escalates" }).oneShot }, startAgent: agentStart as never });
    await merge();
    // Held for the day's one question (decision 0066): a yes there combines exactly this commit and result, the owner
    // still escalating, and "Send it back" gives it to an agent.
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    // An allowed merge is queued again at once; the next merge then combines it.
    const took = async () => {
      if (getSessionById(sessionId)!.integrationState?.status !== "queued") return false;
      await merge();
      return getSessionById(sessionId)!.integrationState!.status === "merged";
    };
    return { item: only(), yes: "allow", no: "revert", sessionId, took };
  }
  if (question === "a change of the policy") {
    await signIn("dev");
    await submit(savePolicyAction, { mode: "preset", preset: "autonomous" });
    return { item: only(), yes: "approve", no: "reject", took: () => loadPolicy(PROJECT).label === "autonomous" };
  }
  updateUserRole(SECOND_ADMIN.id, "admin");
  const { version } = delivery();
  expect(changeWorkflow(PROJECT, CHANGE_DELIVERY, { steps: edited(delivery().steps, "removes the Security review") }, "u-admin").status).toBe("asked");
  return { item: only(), yes: "approve", no: "reject", took: () => delivery().version > version && !delivery().steps.some((step) => step.id === "security_review") };
}

async function answer(raised: Raised, user: { id: string; role: UserRole }, optionId = raised.yes): Promise<Observed> {
  const result = await answerDecision({ itemId: raised.item.id, user, optionId });
  if (await raised.took()) return { outcome: result.ok ? "answer counts" : "it took effect although it was refused" };
  return { outcome: "refused", text: result.ok ? (result.outcome ?? "") : result.error };
}

async function signIn(account: SettingsScenario["account"]) {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

/** Posts a settings form and returns where the page would go next. */
async function submit(action: (data: FormData) => Promise<void>, values: Record<string, string>): Promise<string> {
  const data = new FormData();
  for (const [key, value] of Object.entries({ projectId: PROJECT, ...values })) data.set(key, value);
  try {
    await action(data);
  } catch (error) {
    const next = controlFlowOutcome(error)?.redirectTo;
    if (next) return next;
    throw error;
  }
  return "";
}

const change = (steps: StepDefinition[], id: string, patch: Partial<StepDefinition>) => steps.map((step) => (step.id === id ? { ...step, ...patch } : step));
const without = (steps: StepDefinition[], id: string) => {
  const needed = steps.find((step) => step.id === id)!.needs;
  return steps.filter((step) => step.id !== id).map((step) => ({ ...step, needs: [...new Set(step.needs.flatMap((need) => (need === id ? needed : [need])))] }));
};

function edited(steps: StepDefinition[], edit: WorkflowEdit): StepDefinition[] {
  if (edit === "removes the Security review") return change(without(steps, "security_review"), "acceptance", { needs: ["architect_review", "ux_review", "quality_manager_review", "quality_review"] });
  if (edit === "removes the plan review") return without(steps, "plan_review");
  if (edit === "removes the last step") return without(steps, "report");
  if (edit === "removes the plan approval's guard") return change(steps, "approval", { guard: undefined });
  if (edit === "lets acceptance start after one review") return change(steps, "acceptance", { needs: ["architect_review"] });
  if (edit === "adds a second acceptance step") return [...steps, { ...steps.find((step) => step.id === "acceptance")!, id: "early_acceptance", needs: ["checks"] }];
  if (edit === "moves a review behind another") return change(steps, "security_review", { needs: ["checks", "architect_review"] });
  if (edit === "renames a step") return change(steps, "acceptance", { name: "Acceptance of the work" });
  throw new Error(`no graph edit for ${edit}`);
}

async function editWorkflow(edit: WorkflowEdit): Promise<string> {
  const { steps, triggers, budgetUsd } = delivery();
  const settings = (values: Record<string, string>) => submit(saveWorkflowSettingsAction, { templateKey: CHANGE_DELIVERY, ...values });
  if (edit === "switches it off") return settings({});
  if (edit === "changes the number of rounds") return settings({ enabled: "on", "limit:acceptance": "2" });
  // The Balanced policy's daily cap is 20 dollars, and the workflow starts above it.
  if (edit === "raises the run budget above the spend cap") return settings({ enabled: "on", budgetUsd: String(budgetUsd + 1) });
  if (edit === "raises the run budget within the spend cap") return settings({ enabled: "on", budgetUsd: "15" });
  const graph = edit === "changes what starts it" ? { steps, triggers: [...triggers, { kind: "cron", cron: "0 5 * * *" }] } : { steps: edited(steps, edit), triggers };
  return submit(saveWorkflowGraphAction, { templateKey: CHANGE_DELIVERY, graph: JSON.stringify(graph) });
}

/** What is in force. The built-in workflow carries the time it was read, so the definition is not compared whole. */
function inForce(): string {
  const { version, steps, triggers, enabled, budgetUsd } = delivery();
  return JSON.stringify([loadPolicy(PROJECT).rules, version, steps, triggers, enabled, budgetUsd]);
}

async function set(scenario: SettingsScenario): Promise<Observed> {
  freshProject();
  await signIn(scenario.account);
  const before = inForce();
  const { change: wanted } = scenario;
  const next =
    wanted.page === "workflow"
      ? await editWorkflow(wanted.edit)
      : await submit(savePolicyAction, { mode: wanted.dailyUsd ? "custom" : "preset", preset: wanted.preset, ...(wanted.dailyUsd ? { dailyUsd: String(wanted.dailyUsd) } : {}) });
  const applied = inForce() !== before;
  const [question] = questions();
  if (question) return { outcome: applied ? "applied, and a person is asked" : "asks a person", rule: question.decision!.ruleId, text: question.detail };
  return applied ? { outcome: "answer counts" } : { outcome: "refused", text: next };
}

async function since(raised: Raised, what: StaleScenario["since"]): Promise<void> {
  const other = ACCOUNTS["an administrator"];
  if (what === "the plan was replaced") setSessionPlan(raised.sessionId!, "Steps:\n1. Something nobody was asked about");
  else if (what === "the work was stopped") transitionSession(raised.sessionId!, "failed", { errorSummary: "Stopped." });
  else if (what === "the workflow was changed") expect(changeWorkflow(PROJECT, CHANGE_DELIVERY, { steps: edited(delivery().steps, "renames a step") }, "u-admin").status).toBe("saved");
  else expect(await answerDecision({ itemId: raised.item.id, user: other, optionId: raised.no })).toMatchObject({ ok: true, alreadyAnswered: false });
}

beforeEach(() => {
  githubMainIsMainTip();
  cookieStore.clear();
  agentStart.mockClear();
});

afterEach(() => {
  setGitHubMainForTests(undefined);
  vi.unstubAllEnvs();
});

describe("whose answer counts", () => {
  const rows = ANSWER_SCENARIOS.flatMap(({ question, answers }) => Object.entries(answers).map(([account, expected]) => ({ question, account: account as Account, expected })));
  it.each(rows)("$question: $account says yes", async ({ question, account, expected }) => {
    const raised = await raise(question);
    if (account === "the operator") admitOperator();
    const user = question === "a change of the delivery workflow" && account === "an administrator" ? SECOND_ADMIN : question === "a change of the delivery workflow" && account === "a power user of the project" ? { id: "u-standard", role: "power_user" as const } : ACCOUNTS[account];
    const result = compared(await answer(raised, user), expected);
    expect(result.observed).toEqual(result.expected);
  });
});

describe("an answer about something that changed", () => {
  it.each(STALE_SCENARIOS)("$name", async (scenario) => {
    const raised = await raise(scenario.question);
    await since(raised, scenario.since);
    const user = scenario.question === "a change of the delivery workflow" ? SECOND_ADMIN : ACCOUNTS["a power user of the project"];
    const result = compared(await answer(raised, user), scenario.expected);
    expect(result.observed).toEqual(result.expected);
  });
});

describe("changes on the settings pages", () => {
  it.each(SETTINGS_SCENARIOS)("$name", async (scenario) => {
    const result = compared(await set(scenario), scenario.expected);
    expect(result.observed).toEqual(result.expected);
  });
});
