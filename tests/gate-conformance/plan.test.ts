/**
 * Plans, from the queue to the agent's start: `dispatchProject` with the real workflow, gates and owner reviews. Faked:
 * the planner's and the owners' Claude runs, the second check's, and the start of the agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));

import { dispatchProject } from "@/lib/autonomy/dispatcher";
import type { DispatchDeps } from "@/lib/autonomy/dispatcher";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { MAX_BATCH_AREAS } from "@/lib/dispatch/areas";
import { createDocumentationTask, createImprovementTaskFromPlaybook, deletePlaybook, getImprovementTask, listAttentionItems, listAutopilotAudit, listPlaybooks, listSessionsForProject, patchImprovementTask, recordClaudeUsage } from "@/lib/mock-db";
import { CHANGE_DELIVERY } from "@/lib/workflows/templates";
import { getDefinition } from "@/lib/workflows/store";
import type { ImprovementTask } from "@/lib/types";
import { PROJECT, setPolicy } from "../autonomy-helpers";
import { customDefinition } from "../workflows-helpers";
import { compared } from "./outcomes";
import type { Observed } from "./outcomes";
import { fakeOwners } from "./owners";
import type { FakeOwners } from "./owners";
import { PLAN_SCENARIOS } from "./plan.scenarios";
import type { PlanScenario } from "./plan.scenarios";
import { freshProject, repository } from "./repository";

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs-1", alreadyRunning: false }));

const ownerId = (templateKey: string) => listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.templateKey === templateKey)!.id;

/** The task, or undefined when the app would not file it (a document only the app writes, decision 0060). */
function queueTask(input: PlanScenario["task"] & { title?: string } = {}): ImprovementTask | undefined {
  const { title = "Tidy a helper", document, priority = 80, ownerApproved, proposal = "Tidy it", replansSoFar, markedToAsk } = input;
  const task = document
    ? createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: ownerId("security-owner"), runId: "r-1", title: "Update a document", proposedChange: "Update it.", docChange: { files: [document], reason: "stale" } })
    : createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "r-1", title, detail: "It is untidy.", recommendation: proposal, priority, ...(ownerApproved ? { ownerPlaybookId: ownerId("architect-owner") } : {}) })!;
  if (!task) return undefined;
  if (replansSoFar) patchImprovementTask(task.id, { ownerReplans: replansSoFar });
  if (markedToAsk) patchImprovementTask(task.id, { askBeforeStart: { reason: markedToAsk, categories: [] } });
  return task;
}

/** More parts of the code than one plan may change. */
const MANY_PARTS = Array.from({ length: MAX_BATCH_AREAS + 1 }, (_, index) => `lib/part-${index}.ts`);

const planner = (scenario: PlanScenario) => {
  let written = 0;
  return vi.fn(async (input: ClaudeOneShotInput) => {
    const whole = !scenario.splitInto || input.prompt.includes("related tasks");
    const steps = !whole ? scenario.splitInto! : written++ && scenario.revisedSteps ? scenario.revisedSteps : scenario.steps;
    const changes = !whole ? ["lib/a.ts"] : scenario.splitInto ? MANY_PARTS : (scenario.changes ?? []);
    const plan = { summary: "Do the task", steps, newRepositories: Array.from({ length: scenario.newRepositories ?? 0 }, (_, index) => ({ name: `new-${index}`, reason: "Needed" })), filesToModify: scenario.filesToModify ?? 1, changedPaths: changes, testSuites: 1, assumptions: [] };
    return { ok: true as const, text: JSON.stringify(plan) } as never;
  });
};

/** Answers the second check for every item it is asked about. */
const secondCheck = (answer: PlanScenario["secondCheck"]): DispatchDeps["judgeRunner"] => async (input) => {
  if (answer === "fails") return { ok: false, code: "claude_error", reason: "down" };
  const ids = [...input.prompt.matchAll(/"id":"(m\d+)"/g)].map((match) => match[1]);
  return { ok: true, text: JSON.stringify({ verdicts: ids.map((id) => ({ id, answer, reason: "Read it." })) }) };
};

function prepare(scenario: PlanScenario): void {
  freshProject();
  if (scenario.task?.document) repository();
  for (const templateKey of scenario.missingOwners ?? []) deletePlaybook(ownerId(templateKey));
  const { spend } = scenario;
  const preset = scenario.policy === "balanced, asking about every plan" ? "balanced" : (scenario.policy ?? "balanced");
  setPolicy(preset, { ...(scenario.policy === preset || !scenario.policy ? {} : { planApproval: "ask" }), ...(spend ? { spend: { dailyUsd: spend.daily, monthlyUsd: spend.monthly } } : {}) });
  if (scenario.secondCheck) vi.stubEnv("RF_HARD_STOP_JUDGE", "1");
  if (scenario.withoutPlanReview) {
    const steps = getDefinition(PROJECT, CHANGE_DELIVERY)!.steps.filter((step) => step.id !== "plan_review");
    customDefinition(steps.map((step) => ({ ...step, needs: step.needs.map((id) => (id === "plan_review" ? "plan" : id)) })), CHANGE_DELIVERY);
  }
}

/** What became of the task: read from what the app stored and started, not from what the call returned. */
function observe(taskId: string): Observed {
  const open = listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision);
  const task = getImprovementTask(taskId)!;
  const session = listSessionsForProject(PROJECT).find((entry) => entry.dispatchedTaskIds?.includes(taskId) && entry.status !== "failed");
  if (startAgent.mock.calls.length) return { outcome: open.length ? "accepted automatically, and a question was raised" : "accepted automatically" };
  const [question] = open;
  if (question) return { outcome: "asks a person", rule: question.decision!.ruleId, text: `${question.detail}` };
  if (task.status === "queued" && !session && task.ownerReplans) return { outcome: "sent back" };
  return { outcome: `nothing was decided (task ${task.status}, session ${session?.status})` };
}

async function decide(scenario: PlanScenario): Promise<{ observed: Observed; owners: FakeOwners; planned: number }> {
  prepare(scenario);
  const spent = () => recordClaudeUsage({ projectId: PROJECT, source: "other", costUsd: scenario.spend!.spent });
  const during = scenario.spend?.when === "during the review";
  let recorded = false;
  const owners = fakeOwners(scenario.owners, () => {
    if (during && !recorded) spent();
    recorded = true;
  });
  if (scenario.spend && !during) spent();
  // Two tasks about one file are planned together.
  const related = ["Tidy lib/a.ts", "Also tidy lib/a.ts"].map((proposal, index) => () => queueTask({ proposal, title: `Tidy helper ${index}` }));
  const task = scenario.splitInto ? related.map((queue) => queue())[0]! : queueTask(scenario.task);
  const planRunner = planner(scenario);
  if (!task) return { observed: { outcome: "refused" }, owners, planned: 0 };
  const dispatch = () => dispatchProject(PROJECT, { planRunner, startAgent, owner: { oneShot: owners.oneShot, repoRoot: "/nonexistent" }, ...(scenario.secondCheck ? { judgeRunner: secondCheck(scenario.secondCheck) } : {}) });
  await dispatch();
  if (scenario.splitInto) {
    expect(getImprovementTask(task.id)).toMatchObject({ status: "queued", requeuedAfter: "split" });
    expect(startAgent).not.toHaveBeenCalled();
    await dispatch();
  }
  return { observed: observe(task.id), owners, planned: planRunner.mock.calls.length };
}

beforeEach(() => {
  startAgent.mockClear();
  vi.mocked(runClaudeOneShot).mockClear();
});

afterEach(() => {
  // Every Claude call of a scenario is one it scripted.
  expect(runClaudeOneShot).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

describe("what the app does with a plan", () => {
  it.each(PLAN_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))("%s", async (_name, scenario) => {
    const { observed } = await decide(scenario);
    const { observed: seen, expected } = compared(observed, scenario.expected);
    expect(seen).toEqual(expected);
  });
});
