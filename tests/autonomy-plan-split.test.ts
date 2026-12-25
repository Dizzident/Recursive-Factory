/** Batches stay within the area cap; an oversized plan is split before approval and no pending question is lost. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

const unreadable = vi.hoisted(() => ({ approvals: false }));
vi.mock("@/lib/playbooks/plan-decisions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/playbooks/plan-decisions")>();
  return {
    ...actual,
    listPersonPlanApprovals: (session: { id: string; projectId: string }) => {
      if (unreadable.approvals) throw new Error("unreadable");
      return actual.listPersonPlanApprovals(session);
    }
  };
});

import { dispatchProject, gatePlanWithoutReview, groupTasks, planIsOversized, planSentBackTasksAlone, reviewBatchPlan, splitOversizedPlan } from "@/lib/autonomy/dispatcher";
import type { PlanFacts } from "@/lib/autonomy/dispatcher";
import { clearFailures } from "@/lib/autonomy/guards";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { cappedAreas, MAX_BATCH_AREAS } from "@/lib/dispatch/areas";
import {
  answerDecisionItem,
  createDecisionItem,
  createImprovementTaskFromPlaybook,
  createSession,
  getImprovementTask,
  getSessionById,
  installOwnerTemplatesForProject,
  listAttentionItems,
  listPlaybooks,
  patchImprovementTask,
  patchSession,
  recordAgentTurn,
  updateSessionClaudeRuntime,
  setSessionPlan,
  transitionSessionStatus,
  listAutopilotAudit
} from "@/lib/mock-db";
import { CLOSED_SENTENCES } from "@/lib/session-status";
import { releaseSlot, reserveSlot } from "@/lib/parallel/capacity";
import { deliveryRunsFor } from "@/lib/workflows/delivery";
import { PROJECT, clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs", alreadyRunning: false }));
let counter = 0;

function task(change: string, extra: { priority?: number } = {}) {
  counter += 1;
  return createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `s-${counter}`, title: `Split ${counter}`, detail: "d", recommendation: change, priority: extra.priority, triageKept: true })!;
}

/** `count` distinct code areas, one of them a file the Architect owns. */
const paths = (count: number) => ["lib/mock-db.ts", ...Array.from({ length: count - 1 }, (_, index) => `lib/part-${index}.ts`)];
const BIG = paths(MAX_BATCH_AREAS + 1);

/** A planner whose plan is oversized while the brief covers several tasks. */
function planner(options: { big?: string[]; filesToModify?: number } = {}) {
  const prompts: string[] = [];
  const planRunner = async (input: ClaudeOneShotInput) => {
    prompts.push(input.prompt);
    const changedPaths = input.prompt.includes("related tasks") ? (options.big ?? BIG) : ["lib/scheduler.ts"];
    return { ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Work"], newRepositories: [], filesToModify: options.filesToModify ?? 2, changedPaths, testSuites: 1, assumptions: [] }) } as never;
  };
  return { prompts, planRunner };
}

type Verdict = Record<string, unknown>;
const reviews = (verdict: Verdict) => async (input: ClaudeOneShotInput) =>
  (input.jsonSchema as { required?: string[] }).required?.includes("answer")
    ? { ok: true as const, text: JSON.stringify({ answer: "Fine.", sources: [], confidence: "high" }) }
    : { ok: true as const, text: JSON.stringify(verdict) };

const APPROVE: Verdict = { decision: "approve", summary: "Fits." };
const questions = () => listAttentionItems({ status: "open" }).filter((item) => item.decision?.action.type === "approve_plan");
const two = () => [task("Change lib/scheduler.ts"), task("Also change lib/scheduler.ts")];

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("balanced");
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
  startAgent.mockClear();
  unreadable.approvals = false;
});

describe("batching", () => {
  const sizes = (batches: ReturnType<typeof groupTasks>) => batches.map((batch) => batch.tasks.length).sort();

  it("does not batch tasks with no shared area just because their type matches", () => {
    expect(sizes(groupTasks([task("Change lib/scheduler.ts"), task("Change lib/auth.ts")]))).toEqual([1, 1]);
    expect(sizes(groupTasks(two()))).toEqual([2]);
  });

  it("keeps a batch within the cap", () => {
    const list = (from: number) => `Change lib/shared.ts ${Array.from({ length: 5 }, (_, index) => `lib/x${from + index}.ts`).join(" ")}`;
    expect(sizes(groupTasks([task(list(0)), task(list(10))]))).toEqual([1, 1]);
  });

  it("does not count docs/ or tests/ towards the cap", () => {
    const docs = Array.from({ length: 12 }, (_, index) => `docs/d${index}.md tests/t${index}.test.ts`).join(" ");
    expect(sizes(groupTasks([task(`Change lib/scheduler.ts ${docs}`), task("Change lib/scheduler.ts")]))).toEqual([2]);
    expect(cappedAreas(["docs/a", "tests", "tests/b", "shared:AGENTS.md", "serial:docs/decisions", "unknown", "lib/a"])).toEqual(["lib/a"]);
    expect(planIsOversized({ changedPaths: [...paths(MAX_BATCH_AREAS), "docs/a.md", "tests/b.test.ts", "AGENTS.md"] })).toBe(false);
    expect(planIsOversized({ changedPaths: BIG })).toBe(true);
  });

  it("does not batch a task that stepped aside with one that did not", () => {
    const [first, second] = two();
    patchImprovementTask(second.id, { gaveWayAt: new Date().toISOString() });
    expect(sizes(groupTasks([first, getImprovementTask(second.id)!]))).toEqual([1, 1]);
  });

  it("puts a task with unknown areas, or one marked to go alone, in a batch of its own", () => {
    expect(sizes(groupTasks([task("Be nicer"), task("Be kinder")]))).toEqual([1, 1]);
    const [first, second] = two();
    patchImprovementTask(second.id, { planAlone: true });
    expect(sizes(groupTasks([first, getImprovementTask(second.id)!]))).toEqual([1, 1]);
  });
});

describe("splitting an oversized plan", () => {
  it("splits before approval: closes the session, requeues each task with no hold and plans them alone", async () => {
    const tasks = two();
    const { planRunner, prompts } = planner();
    const result = await dispatchProject(PROJECT, { planRunner, startAgent });

    expect(result).toMatchObject({ status: "waiting", code: "held" });
    expect(questions()).toHaveLength(0);
    expect(startAgent).not.toHaveBeenCalled();
    for (const { id } of tasks) {
      const requeued = getImprovementTask(id)!;
      expect(requeued).toMatchObject({ status: "queued", planAlone: true, requeuedAfter: "split" });
      expect(requeued.holdUntil).toBeUndefined();
      expect(requeued.dispatchSessionId).toBeUndefined();
      expect(requeued.askPlanApproval).toBeUndefined();
    }
    expect(prompts).toHaveLength(1);

    await dispatchProject(PROJECT, { planRunner, startAgent });
    expect(prompts).toHaveLength(2);
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("starts and asks nothing when a person's approvals cannot be read", async () => {
    const tasks = two();
    unreadable.approvals = true;
    await dispatchProject(PROJECT, { planRunner: planner().planRunner, startAgent }).catch(() => undefined);
    expect(startAgent).not.toHaveBeenCalled();
    for (const { id } of tasks) expect(getImprovementTask(id)!.planAlone).toBeUndefined();
  });

  it("closes the delivery run and the session, with the reason", async () => {
    two();
    await dispatchProject(PROJECT, { planRunner: planner().planRunner, startAgent });
    const sessionId = listAutopilotAudit(PROJECT).find((entry) => entry.summary.startsWith("Split the plan of"))!.refs!.sessionId;
    expect(getSessionById(sessionId)).toMatchObject({ status: "failed", closedReason: "split" });
    const [run] = deliveryRunsFor(sessionId);
    expect(["running", "waiting"]).not.toContain(run.status);
    expect(run.states.approval.detail).toBe(CLOSED_SENTENCES.split);
  });

  it.each([
    ["the plan is risky", { filesToModify: 40 }, "balanced"],
    ["the policy asks for every plan", {}, "every-plan"]
  ] as const)("hands a pending question to every part when %s", async (_label, options, preset) => {
    setPolicy("balanced", preset === "every-plan" ? { planApproval: "ask" } : {});
    const tasks = two();
    await dispatchProject(PROJECT, { planRunner: planner(options).planRunner, startAgent });
    for (const { id } of tasks) {
      expect(getImprovementTask(id)!.askPlanApproval!.reasons.join()).toContain(`tasks ${tasks.map((entry) => entry.id).join(", ")}`);
    }
    // Each part asks, although the policy is back to one that would not.
    setPolicy("balanced");
    await dispatchProject(PROJECT, { planRunner: planner().planRunner, startAgent });
    expect(questions()).toHaveLength(1);
    expect(questions()[0].detail).toContain("had to ask");
    expect(startAgent).not.toHaveBeenCalled();
  });

  /** An approved, not started session with two tasks, for calling the split directly. */
  function plannedSession(taskCount = 2) {
    const tasks = two().slice(0, taskCount);
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Improvements" });
    setSessionPlan(session.id, "Steps:\n1. Work");
    patchSession(session.id, { dispatchedTaskIds: tasks.map((entry) => entry.id), type: "improvement" });
    for (const { id } of tasks) patchImprovementTask(id, { status: "testing", dispatchSessionId: session.id });
    return { session, tasks };
  }
  const facts = (changedPaths: string[] = BIG): PlanFacts => ({ planText: "Work", newRepositories: 0, filesToModify: 1, changedPaths });
  const AUTO = { outcome: "auto" as const, ruleId: "plan_approval", reason: "Routine." };
  const HARD = { outcome: "ask" as const, ruleId: "hard_stop:payments", reason: "It touches payments." };

  it.each<[string, (sessionId: string) => void]>([
    ["has an agent turn", (id) => void recordAgentTurn(id, { state: "idle" })],
    ["has a conversation", (id) => void updateSessionClaudeRuntime({ sessionId: id, runtimeSessionId: "rt-1" })],
    ["is starting, with its slot reserved", (id) => reserveSlot(id)]
  ])("leaves an approved plan that %s", (_label, start) => {
    const { session, tasks } = plannedSession();
    start(session.id);
    try {
      expect(getSessionById(session.id)!.status).toBe("approved");
      expect(splitOversizedPlan(session.id, { gate: AUTO, facts: facts() })).toBe(false);
      expect(getImprovementTask(tasks[0].id)!.dispatchSessionId).toBe(session.id);
    } finally {
      releaseSlot(session.id);
    }
  });

  it.each([
    ["a hard stop", HARD],
    ["a blocker", { outcome: "ask" as const, ruleId: "plan_approval", reason: "An owner escalated the plan or could not review it." }]
  ])("carries the reason of %s to every part", (_label, gate) => {
    const { session, tasks } = plannedSession();
    expect(splitOversizedPlan(session.id, { gate, facts: facts(), concerns: ["Do not drop the check."] })).toBe(true);
    for (const { id } of tasks) {
      expect(getImprovementTask(id)!.askPlanApproval).toEqual({ reasons: [expect.stringContaining(gate.reason)], concerns: ["Do not drop the check."] });
    }
  });

  it("redacts and bounds what it carries", () => {
    const { session, tasks } = plannedSession();
    splitOversizedPlan(session.id, { gate: HARD, facts: facts(), concerns: [`sk-ant-abcdefghijklmnopqrstuvwx ${"long ".repeat(1000)}`] });
    const [note] = getImprovementTask(tasks[0].id)!.askPlanApproval!.concerns!;
    expect(note).not.toContain("sk-ant-abcdefghij");
    expect(note.length).toBeLessThan(1400);
  });

  it("cannot have a carried question cleared by a later patch", () => {
    const { session, tasks } = plannedSession();
    splitOversizedPlan(session.id, { gate: HARD, facts: facts() });
    patchImprovementTask(tasks[0].id, { askPlanApproval: undefined });
    patchImprovementTask(tasks[0].id, { askPlanApproval: { reasons: [] } });
    expect(getImprovementTask(tasks[0].id)!.askPlanApproval!.reasons).toHaveLength(1);
  });

  it("asks about a part when the workflow has no owner review step", async () => {
    const { session, tasks } = plannedSession(1);
    expect((await gatePlanWithoutReview(session.id, facts(["lib/a.ts"]))).outcome).toBe("auto");
    patchImprovementTask(tasks[0].id, { askPlanApproval: { reasons: ["The larger plan had to ask."] } });
    expect(await gatePlanWithoutReview(session.id, facts(["lib/a.ts"]))).toMatchObject({ outcome: "ask", reason: expect.stringContaining("The larger plan had to ask.") });
  });

  it("leaves a plan a person approved, a single task, a started plan and a small plan", () => {
    const approved = plannedSession();
    const item = createDecisionItem({
      projectId: PROJECT,
      title: "Approve",
      detail: "d",
      recommendation: undefined,
      severity: "warning",
      decision: { question: "q", options: [], ruleId: "plan_approval", dedupeKey: `plan:${approved.session.id}`, batchId: "b", action: { type: "approve_plan", sessionId: approved.session.id } }
    });
    answerDecisionItem(item.id, { optionId: "approve", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    expect(splitOversizedPlan(approved.session.id, { gate: AUTO, facts: facts() })).toBe(false);
    expect(splitOversizedPlan(plannedSession(1).session.id, { gate: AUTO, facts: facts() })).toBe(false);
    expect(splitOversizedPlan(plannedSession().session.id, { gate: AUTO, facts: facts(paths(MAX_BATCH_AREAS)) })).toBe(false);
    const started = plannedSession();
    transitionSessionStatus(started.session.id, "executing");
    expect(splitOversizedPlan(started.session.id, { gate: AUTO, facts: facts() })).toBe(false);
    expect(getSessionById(approved.session.id)!.status).toBe("approved");
  });
});

describe("splitting after the owners' review", () => {
  beforeEach(() => {
    installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  });

  const run = (verdict: Verdict, plan = planner({ filesToModify: 40 })) => dispatchProject(PROJECT, { planRunner: plan.planRunner, startAgent, owner: { oneShot: reviews(verdict) } });

  async function expectCarried(tasks: ReturnType<typeof two>, ...said: string[]) {
    for (const { id } of tasks) {
      const carried = getImprovementTask(id)!.askPlanApproval!;
      for (const text of said) expect(carried.concerns!.join("\n")).toContain(text);
    }
    // The next part's planner is told, the owners approve its plan, and a person is still asked.
    const next = planner({ filesToModify: 40 });
    await run(APPROVE, next);
    for (const text of said) {
      expect(next.prompts[0]).toContain(text);
      expect(questions()[0].detail).toContain(text);
    }
    expect(startAgent).not.toHaveBeenCalled();
  }

  it("does not split or plan again when an owner marked a reversal: a person decides", async () => {
    const tasks = two();
    const plan = planner({ filesToModify: 40 });
    await run({ decision: "request_changes", summary: "No.", reasons: ["Reverses an earlier request: undo it."] }, plan);
    await run(APPROVE, plan);
    expect(plan.prompts).toHaveLength(1);
    expect(listAutopilotAudit(PROJECT).some((entry) => entry.summary.startsWith("Split the plan of"))).toBe(false);
    for (const { id } of tasks) expect(getImprovementTask(id)!.planAlone).toBeUndefined();
    expect(questions()).toHaveLength(1);
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("keeps an owner's escalation and recommendation with every part", async () => {
    const tasks = two();
    await run({ decision: "escalate", summary: "A person must choose the schema.", recommendation: "Pick the small one." });
    await expectCarried(tasks, "A person must choose the schema.", "Pick the small one.");
  });

  it("keeps the requested changes left after MAX_OWNER_REPLANS with every part", async () => {
    const tasks = two();
    for (const { id } of tasks) patchImprovementTask(id, { ownerReplans: 2 });
    await run({ decision: "request_changes", summary: "No.", reasons: ["Add the migration step."] });
    await expectCarried(tasks, "Add the migration step.");
  });

  it.each([
    ["a hard stop", "hard_stop:payments"],
    ["a blocker", "plan_approval"],
    ["risk", "plan_approval"],
    ["the policy", "plan_approval"]
  ])("still asks after the owners approve, when %s asked about the larger plan", async (label, ruleId) => {
    const planned = async (carried: boolean) => {
      const owned = task("Change lib/mock-db.ts");
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Improvement" });
      setSessionPlan(session.id, "Work");
      patchSession(session.id, { dispatchedTaskIds: [owned.id], type: "improvement" });
      patchImprovementTask(owned.id, {
        status: "testing",
        dispatchSessionId: session.id,
        ...(carried ? { askPlanApproval: { reasons: [`The larger plan had to ask (${ruleId}): ${label}.`] } } : {})
      });
      const facts: PlanFacts = { planText: "Work", newRepositories: 0, filesToModify: 40, changedPaths: ["lib/mock-db.ts"] };
      return (await reviewBatchPlan(PROJECT, session.id, facts, { owner: { oneShot: reviews(APPROVE) } })).gate;
    };
    expect((await planned(false)).outcome).toBe("auto");
    expect(await planned(true)).toMatchObject({ outcome: "ask", reason: expect.stringContaining(label) });
  });

  it("carries the question when the owners send back an oversized plan that would have asked", async () => {
    const tasks = two();
    await run({ decision: "request_changes", summary: "No.", reasons: ["Add the migration step."] });
    for (const { id } of tasks) {
      const sent = getImprovementTask(id)!;
      expect(sent).toMatchObject({ status: "queued", planAlone: true, ownerReplans: 1 });
      expect(sent.ownerNotes!.join()).toContain("Add the migration step.");
      expect(sent.holdUntil).toBeDefined();
      expect(sent.askPlanApproval!.concerns!.join()).toContain("Add the migration step.");
    }
  });

  it("only marks a sent-back task to go alone when nothing would have asked, or nothing is split", () => {
    const planned = (count: number) => {
      const tasks = two().slice(0, count);
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Improvements" });
      for (const { id } of tasks) patchImprovementTask(id, { status: "testing", dispatchSessionId: session.id });
      patchSession(session.id, { dispatchedTaskIds: tasks.map((entry) => entry.id) });
      return { sessionId: session.id, tasks };
    };
    const several = planned(2);
    planSentBackTasksAlone(several.sessionId, { gate: { outcome: "auto", ruleId: "plan_approval", reason: "Routine." } });
    const single = planned(1);
    planSentBackTasksAlone(single.sessionId, { gate: { outcome: "ask", ruleId: "plan_approval", reason: "Risky." } });
    for (const { id } of [...several.tasks, ...single.tasks]) {
      expect(getImprovementTask(id)).toMatchObject({ planAlone: true });
      expect(getImprovementTask(id)!.askPlanApproval).toBeUndefined();
    }
  });
});
