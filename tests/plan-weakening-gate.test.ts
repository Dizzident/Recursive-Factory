import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { gatePlanWithoutReview, reviewBatchPlan, splitOversizedPlan } from "@/lib/autonomy/dispatcher";
import { clearFailures } from "@/lib/autonomy/guards";
import { namesWeakening } from "@/lib/autonomy/hard-stops";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import { createImprovementTaskFromPlaybook, createSession, getImprovementTask, installOwnerTemplatesForProject, listPlaybooks, patchImprovementTask, patchSession, setSessionPlan } from "@/lib/mock-db";
import { PROJECT, clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";

const REASON = "It says it weakens a check";

/** Plans that name a weakening in the fixed form, however they word what surrounds it. */
const NAMED: Array<[string, string]> = [
  ["a step", "Summary: Tidy the list.\n\nSteps:\n1. Weakening to accept: owners read one more file."],
  ["the summary", "Summary: Tidy the list. Weakening to accept: A, a delegate may answer.\n\nSteps:\n1. Do it."],
  ["upper case", "1. WEAKENING TO ACCEPT: the check is skipped."],
  ["mixed case", "1. weakening To Accept: the check is skipped."],
  ["a line break inside it", "1. Weakening to\n   accept: the check is skipped."],
  ["a line break before the colon", "1. Weakening to accept\n: the check is skipped."],
  ["extra spaces and tabs", "1. Weakening   to\t\taccept  : the check is skipped."],
  ["a Windows line end", "1. Weakening\r\nto accept: the check is skipped."],
  ["a negation before it", "1. This is not really a Weakening to accept: nothing changes."],
  ["quoted in backticks", "1. No step starts `Weakening to accept:` here."],
  ["bold", "1. **Weakening to accept:** the check is skipped."],
  ["rewording after it", "1. Weakening to accept: none; in fact this is stricter."],
  ["bold that closes before the colon", "1. **Weakening to accept**: owners read one more file."],
  ["backticks that close before the colon", "1. `Weakening to accept`: owners read one more file."],
  ["marks between the words", "1. *Weakening* _to_ **accept**: the check is skipped."],
  ["a letter label", "1. Weakening to accept (A): a delegate may answer."],
  ["a longer label", "1. Weakening to accept (option B): a delegate may answer."],
  ["a square label in bold", "1. **Weakening to accept [2]**: a delegate may answer."]
];

const PLAIN = ["Summary: Tidy the list.\n\nSteps:\n1. Do the work.", "1. A weakening to accept or refuse is out of scope.", "1. Weakening: none. To accept: the new rule."];

const facts = (planText: string) => ({ planText, newRepositories: 0, filesToModify: 1 });
/** Large enough that the owners review it first. */
const risky = (planText: string) => ({ ...facts(planText), filesToModify: 500 });

function session() {
  const created = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Improve" });
  setSessionPlan(created.id, "Steps:\n1. Do the work");
  patchSession(created.id, { dispatchedTaskIds: [] });
  return created;
}

function owners(verdicts: Array<Record<string, unknown>> = []) {
  const reviews: ClaudeOneShotInput[] = [];
  const oneShot = async (input: ClaudeOneShotInput): Promise<ClaudeOneShotResult> => {
    reviews.push(input);
    return { ok: true, text: JSON.stringify(verdicts.shift() ?? { decision: "approve", summary: "Fine." }) };
  };
  return { reviews, deps: { oneShot, repoRoot: "/nonexistent" } };
}

const planRunner = (step: string) => async () =>
  ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: [step], newRepositories: [], filesToModify: 500, changedPaths: [], testSuites: 1, assumptions: [] }) }) as never;

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("balanced");
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
});

describe("namesWeakening", () => {
  it.each(NAMED)("finds the fixed form in %s", (_, planText) => {
    expect(namesWeakening(planText)).toBe(true);
  });

  it.each(PLAIN)("leaves other wording alone: %s", (planText) => {
    expect(namesWeakening(planText)).toBe(false);
  });
});

describe("a plan that names a weakening reaches a person", () => {
  it.each(NAMED)("without an owner review: %s", async (_, planText) => {
    const gate = await gatePlanWithoutReview(session().id, facts(planText));
    expect(gate).toMatchObject({ outcome: "ask", ruleId: "plan_approval" });
    expect(gate.reason).toContain(REASON);
  });

  it.each(NAMED)("when every owner approves: %s", async (_, planText) => {
    const fake = owners();
    const result = await reviewBatchPlan(PROJECT, session().id, risky(planText), { owner: fake.deps });
    expect(fake.reviews.length).toBeGreaterThan(0);
    expect(result.decisions.every((decision) => decision.decision === "approve")).toBe(true);
    expect(result.gate).toMatchObject({ outcome: "ask" });
    expect(result.gate.reason).toContain(REASON);
  });

  it("when the plan is small enough that no owner reads it", async () => {
    const result = await reviewBatchPlan(PROJECT, session().id, facts(NAMED[0][1]), { owner: owners().deps });
    expect(result.decisions).toEqual([]);
    expect(result.gate.outcome).toBe("ask");
    expect(result.gate.reason).toContain(REASON);
  });

  it("when a revision drops the words an earlier version had", async () => {
    const fake = owners([{ decision: "request_changes", summary: "No.", reasons: ["Say less."] }]);
    const result = await reviewBatchPlan(PROJECT, session().id, risky(NAMED[0][1]), { owner: fake.deps, planRunner: planRunner("Do the work") });
    expect(result.revisions).toBe(1);
    expect(namesWeakening(result.facts.planText)).toBe(false);
    expect(result.gate.outcome).toBe("ask");
    expect(result.gate.reason).toContain(REASON);
  });

  it("when only a revision names it", async () => {
    const fake = owners([{ decision: "request_changes", summary: "No.", reasons: ["Say more."] }]);
    const result = await reviewBatchPlan(PROJECT, session().id, risky(PLAIN[0]), { owner: fake.deps, planRunner: planRunner("Weakening to accept: owners read more.") });
    expect(result.revisions).toBe(1);
    expect(result.gate.outcome).toBe("ask");
    expect(result.gate.reason).toContain(REASON);
  });
});

describe("a split of a plan that names a weakening", () => {
  it("leaves every part asking, though its own plan does not name it", async () => {
    const parent = session();
    const tasks = ["one", "two"].map((name) => createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `split-${name}`, title: `Split ${name}`, detail: "d", recommendation: "Tidy" })!);
    for (const task of tasks) patchImprovementTask(task.id, { status: "testing", dispatchSessionId: parent.id });
    patchSession(parent.id, { dispatchedTaskIds: tasks.map((task) => task.id) });
    const wide = { ...facts(NAMED[0][1]), changedPaths: Array.from({ length: 30 }, (_, index) => `lib/area${index}/file.ts`) };
    const gate = await gatePlanWithoutReview(parent.id, wide);
    expect(splitOversizedPlan(parent.id, { gate, facts: wide })).toBe(true);

    const part = session();
    patchSession(part.id, { dispatchedTaskIds: [getImprovementTask(tasks[0].id)!.id] });
    const next = await gatePlanWithoutReview(part.id, facts(PLAIN[0]));
    expect(next.outcome).toBe("ask");
    expect(next.reason).toContain("had to ask");
  });
});

describe("a plan without the words behaves as before", () => {
  it.each(PLAIN)("is approved as today: %s", async (planText) => {
    expect((await gatePlanWithoutReview(session().id, facts(planText))).outcome).toBe("auto");
    const result = await reviewBatchPlan(PROJECT, session().id, risky(planText), { owner: owners().deps });
    expect(result.gate.outcome).toBe("auto");
    expect(result.gate.reason).not.toContain(REASON);
  });
});
