/** The project switch "hold new tasks", on every path that starts a task, and holds that a later one must not shorten. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

import { answerDecision } from "@/lib/autonomy/decisions";
import {
  BACKFILLS_PER_WAITING_PLAN,
  dispatchApprovedTasks,
  dispatchProject,
  GIVE_WAY_AFTER_MS,
  holdTasksForBudget,
  launchBatch,
  onSessionFailed,
  releaseInterruptedPlans,
  releaseRejectedSession,
  releaseWaitingPlan,
  splitOversizedPlan,
  waitForPlanningForTests
} from "@/lib/autonomy/dispatcher";
import { failureCount } from "@/lib/autonomy/guards";
import { areNewTasksHeld, holdNewTasks, releaseNewTasks } from "@/lib/dispatch/pause";
import { runProjectPass } from "@/lib/dispatch/pass";
import {
  createDocumentationTask,
  createImprovementTaskFromPlaybook,
  createSession,
  getAttentionItem,
  getImprovementTask,
  getSessionById,
  incrementAutopilotCounter,
  listAttentionItems,
  patchImprovementTask,
  patchSession,
  setProjectMaxParallelSessions,
  setSessionPlan,
  transitionSessionStatus,
  writeMetadataValue
} from "@/lib/mock-db";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, setPolicy } from "./autonomy-helpers";

const answerText = (steps = ["Edit lib/a.ts"], changedPaths = ["lib/a.ts"]) => JSON.stringify({ summary: "s", steps, newRepositories: [], filesToModify: 1, changedPaths, testSuites: 1, assumptions: [] });
const plan = vi.fn(async () => ({ ok: true, text: answerText() }) as never);
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs", alreadyRunning: false }));
const deps = { planRunner: plan, startAgent };
let made = 0;
const task = (extra: Partial<Parameters<typeof createImprovementTaskFromPlaybook>[0]> = {}) =>
  createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `h-${(made += 1)}`, title: `Tidy lib/a${made}.ts`, detail: "d", recommendation: `Fix lib/a${made}.ts`, triageKept: true, ...extra })!;
const pass = () => runProjectPass(PROJECT, { deps });
const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60_000).toISOString();

function approvedSession(tasks: string[] = []) {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/z/x.ts" });
  setSessionPlan(session.id, "Steps:\n1. Do it");
  patchSession(session.id, { type: "improvement", areas: ["lib/z"], dispatchedTaskIds: tasks.length ? tasks : undefined });
  for (const id of tasks) patchImprovementTask(id, { status: "testing", dispatchSessionId: session.id });
  return session.id;
}

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("balanced");
  setProjectMaxParallelSessions(PROJECT, 4);
  plan.mockClear();
  startAgent.mockClear();
});

afterEach(async () => {
  await waitForPlanningForTests();
  vi.unstubAllEnvs();
});

describe("holding new tasks", () => {
  it("does not dispatch a task filed after the switch, and does once the hold ends", async () => {
    holdNewTasks(PROJECT, "rework", "u-admin");
    const late = task();
    expect(await pass()).toMatchObject({ code: "tasks_held", queueDepth: 1 });
    await waitForPlanningForTests();
    expect(plan).not.toHaveBeenCalled();
    expect(getImprovementTask(late.id)).toMatchObject({ status: "queued" });
    expect(getImprovementTask(late.id)!.holdUntil).toBeUndefined();

    releaseNewTasks(PROJECT);
    expect(await pass()).toMatchObject({ code: "dispatched" });
    await waitForPlanningForTests();
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it("holds what an owner's run files, whatever its approval, priority or labels", async () => {
    vi.stubEnv("RF_PROCESS_TASK_PERCENT", "100");
    holdNewTasks(PROJECT, "rework");
    task({ ownerPlaybookId: "pb-owner", priority: 100, labels: ["urgent", "security"] });
    createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: "pb-owner", runId: "r", title: "Update docs", proposedChange: "c", docChange: { reason: "r", files: [] } as never });
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "waiting", code: "tasks_held" });
    expect(plan).not.toHaveBeenCalled();
  });

  it("still starts an approved session", async () => {
    const id = approvedSession();
    patchSession(id, { autoStart: true });
    holdNewTasks(PROJECT, "rework");
    task();
    expect(await pass()).toMatchObject({ code: "dispatched", startedSessionIds: [id] });
    await waitForPlanningForTests();
    expect(plan).not.toHaveBeenCalled();
  });

  it("keeps tasks a person approved queued, with the approval, and starts them after the hold without asking again", async () => {
    setPolicy("guided");
    const queued = task();
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "asked" });
    const question = listAttentionItems({ status: "open" }).find((item) => item.decision?.action.type === "dispatch_tasks")!;
    holdNewTasks(PROJECT, "rework");
    await answerDecision({ itemId: question.id, user: { id: "u-admin", role: "admin" }, optionId: "approve" });
    expect(getAttentionItem(question.id)!.decision!.answer!.outcome).toBe("Not started: New tasks are on hold for this project; they stay queued until the hold ends.");
    expect(plan).not.toHaveBeenCalled();
    expect(getImprovementTask(queued.id)).toMatchObject({ status: "queued", startApproval: { by: "person", unused: true } });
    expect(getImprovementTask(queued.id)!.dispatchSessionId).toBeUndefined();

    releaseNewTasks(PROJECT);
    await dispatchProject(PROJECT, deps);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(getImprovementTask(queued.id)!.dispatchSessionId).toBeTruthy();
  });

  it("leaves a task's own hold and its approval when an approved start meets the switch", async () => {
    const queued = task();
    const until = inDays(1);
    patchImprovementTask(queued.id, { holdUntil: until, holdReason: "rejected_plan" });
    holdNewTasks(PROJECT, "rework");
    expect(await dispatchApprovedTasks([queued.id], deps, { texts: { [queued.id]: "t" }, by: "operator" })).toMatchObject({ status: "waiting", code: "tasks_held" });
    expect(plan).not.toHaveBeenCalled();
    expect(getImprovementTask(queued.id)).toMatchObject({ holdUntil: until, holdReason: "rejected_plan" });
  });

  it("refuses at the last step a batch chosen before the switch, with no failure counted and the approval unused", async () => {
    const queued = task();
    patchImprovementTask(queued.id, { startApproval: { text: "t", by: "person", unused: true } });
    // The pass chooses the batch and returns; its planning begins after the switch is set.
    const running = dispatchProject(PROJECT, deps, { outsideLock: true });
    holdNewTasks(PROJECT, "rework");
    await running;
    await waitForPlanningForTests();
    expect(await launchBatch(PROJECT, [getImprovementTask(queued.id)!], deps)).toMatchObject({ status: "waiting", code: "tasks_held" });
    expect(plan).not.toHaveBeenCalled();
    expect(failureCount("task", queued.id)).toBe(0);
    expect(getImprovementTask(queued.id)!.dispatchAttempts ?? 0).toBe(0);
    expect(getImprovementTask(queued.id)!.dispatchState).toBeUndefined();
    expect(getImprovementTask(queued.id)!.startApproval?.unused).toBe(true);
  });

  it("does not run a timed-out plan again", async () => {
    task();
    const timesOut = vi.fn(async () => {
      holdNewTasks(PROJECT, "rework");
      return { ok: false as const, code: "timeout" as const, reason: "Claude did not respond within 600 seconds." };
    });
    await dispatchProject(PROJECT, { planRunner: timesOut, startAgent });
    expect(timesOut).toHaveBeenCalledTimes(1);
  });

  it("holds only its own project, and counts a value it cannot read as a hold", async () => {
    holdNewTasks("p-elsewhere", "another project");
    expect(areNewTasksHeld(PROJECT)).toBe(false);
    writeMetadataValue(`new_tasks_held:${PROJECT}`, "{not json");
    expect(areNewTasksHeld(PROJECT)).toBe(true);
    writeMetadataValue(`new_tasks_held:${PROJECT}`, "{}");
    expect(areNewTasksHeld(PROJECT)).toBe(true);
    task();
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ code: "tasks_held" });
    releaseNewTasks(PROJECT);
    expect(areNewTasksHeld(PROJECT)).toBe(false);
  });

  it("closes no waiting plan for urgent work that could not start", async () => {
    const { session, urgent } = waitingPlan();
    holdNewTasks(PROJECT, "rework");
    await dispatchProject(PROJECT, deps);
    expect(listAttentionItems({ status: "open" }).filter((item) => item.decision?.action.type === "release_plan")).toEqual([]);
    expect(await releaseWaitingPlan(PROJECT, session, "u-admin")).toBe(false);
    expect(getSessionById(session)!.status).toBe("approved");
    releaseNewTasks(PROJECT);
    expect(await releaseWaitingPlan(PROJECT, session, "u-admin")).toBe(true);
    expect(getImprovementTask(urgent)!.status).toBe("queued");
  });
});

/** A plan that has waited long to start behind a running session, and a more urgent task its areas hold back. */
function waitingPlan(owned = task({ priority: 50, recommendation: "Change lib/scheduler.ts" })) {
  const running = executingSession({ idle: false });
  patchSession(running.id, { areas: ["lib/logging"] });
  const session = approvedSession([owned.id]);
  patchSession(session, { areas: ["lib/scheduler", "lib/logging"], autoStart: true, waitingSince: new Date(Date.now() - GIVE_WAY_AFTER_MS * 2).toISOString() });
  for (let used = 0; used < BACKFILLS_PER_WAITING_PLAN; used += 1) incrementAutopilotCounter(`backfill:${session}`);
  const urgent = task({ priority: 90, recommendation: "Change lib/scheduler.ts" });
  return { session, urgent: urgent.id, owned: owned.id };
}

describe("the longer hold wins", () => {
  const LONG = inDays(30);
  const longHeld = (id: string) => patchImprovementTask(id, { holdUntil: LONG, holdReason: "gave_way" });
  const expectLong = (id: string) => expect(getImprovementTask(id)).toMatchObject({ status: "queued", holdUntil: LONG, holdReason: "gave_way" });

  it("a failed session does not shorten a longer hold, and still counts the failure", () => {
    const queued = task();
    const id = approvedSession([queued.id]);
    longHeld(queued.id);
    transitionSessionStatus(id, "executing");
    transitionSessionStatus(id, "failed", { errorSummary: "Build broke" });
    onSessionFailed(id);
    expectLong(queued.id);
    expect(getImprovementTask(queued.id)!.dispatchAttempts).toBe(1);
  });

  it("a failed session replaces a hold that ends before its backoff", () => {
    const queued = task();
    const id = approvedSession([queued.id]);
    patchImprovementTask(queued.id, { holdUntil: new Date(Date.now() + 1000).toISOString(), holdReason: "gave_way" });
    transitionSessionStatus(id, "executing");
    transitionSessionStatus(id, "failed", { errorSummary: "Build broke" });
    onSessionFailed(id);
    expect(getImprovementTask(queued.id)).toMatchObject({ holdReason: "failure" });
    expect(getImprovementTask(queued.id)!.holdUntil! > new Date(Date.now() + 60_000).toISOString()).toBe(true);
  });

  it("neither a rejected plan nor a refused budget shortens it", () => {
    const queued = task();
    const id = approvedSession([queued.id]);
    longHeld(queued.id);
    expect(releaseRejectedSession(id, "u-admin")).toBe(true);
    expectLong(queued.id);
    patchImprovementTask(queued.id, { holdUntil: inDays(60) });
    holdTasksForBudget(PROJECT, [queued.id]);
    expect(getImprovementTask(queued.id)!.holdUntil! > inDays(50)).toBe(true);
  });

  it("a plan that gives way does not shorten it", async () => {
    const { session, owned } = waitingPlan();
    longHeld(owned);
    expect(await releaseWaitingPlan(PROJECT, session, "u-admin")).toBe(true);
    expectLong(owned);
  });

  it("a failed plan does not shorten a hold set while it was written", async () => {
    const queued = task();
    await dispatchProject(PROJECT, {
      planRunner: vi.fn(async () => {
        longHeld(queued.id);
        return { ok: false as const, code: "claude_error" as const, reason: "Crashed" };
      }) as never,
      startAgent
    });
    expectLong(queued.id);
  });

  it("a hold set while the plan was written outlives the plan and a split of it", async () => {
    const first = task({ recommendation: "Change lib/scheduler.ts" });
    const second = task({ recommendation: "Change lib/scheduler.ts too" });
    const runner = vi.fn(async () => {
      longHeld(first.id);
      return { ok: true, text: answerText() } as never;
    });
    await launchBatch(PROJECT, [first, second], { planRunner: runner, startAgent: vi.fn(async () => ({ ok: false as const, reason: "later" })) });
    expect(getImprovementTask(first.id)).toMatchObject({ status: "testing", holdUntil: LONG });

    const session = approvedSession([first.id, second.id]);
    const changedPaths = Array.from({ length: 12 }, (_, index) => `lib/part${index}/a.ts`);
    expect(splitOversizedPlan(session, { gate: { outcome: "auto", ruleId: "plan_approval", reason: "" }, concerns: [], facts: { planText: "p", newRepositories: 0, filesToModify: 12, changedPaths } })).toBe(true);
    expectLong(first.id);
    expect(getImprovementTask(second.id)!.holdUntil).toBeUndefined();
  });

  it("an interrupted plan goes back with a hold that still runs", () => {
    const queued = task();
    const id = approvedSession([queued.id]);
    longHeld(queued.id);
    expect(releaseInterruptedPlans(PROJECT, new Date(Date.now() + 60 * 60_000))).toEqual([id]);
    expectLong(queued.id);
  });

  it("a person's own answer still ends a hold", async () => {
    const queued = task();
    longHeld(queued.id);
    await dispatchApprovedTasks([queued.id], deps);
    expect(getImprovementTask(queued.id)!.dispatchSessionId).toBeTruthy();
  });
});
