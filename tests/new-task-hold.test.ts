/** The project switch "hold new tasks", on every path that starts a task, and holds that a later one must not shorten. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

import { spawnSync } from "node:child_process";

import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import {
  BACKFILLS_PER_WAITING_PLAN,
  declineTasks,
  dispatchApprovedTasks,
  dispatchProject,
  GIVE_WAY_AFTER_MS,
  holdAfterFailedLaunch,
  holdTasksForBudget,
  launchBatch,
  onSessionFailed,
  releaseInterruptedPlans,
  releaseRejectedSession,
  releaseWaitingPlan,
  splitOversizedPlan,
  waitForPlanningForTests
} from "@/lib/autonomy/dispatcher";
import { listOperatorCommits } from "@/lib/auto-update/main-move";
import { listRuns } from "@/lib/workflows/store";
import { failureCount } from "@/lib/autonomy/guards";
import { resetBackgroundJobsForTests, setBackgroundJobCapsProvider } from "@/lib/claude/background-jobs";
import { areNewTasksHeld, holdNewTasks, holdTasksForRollback, releaseNewTasks, ROLLBACK_HOLD_UNTIL } from "@/lib/dispatch/pause";
import { runProjectPass } from "@/lib/dispatch/pass";
import { rollbackQuestions } from "@/lib/dispatch/rollback-questions";
import {
  createDocumentationTask,
  createImprovementTaskFromPlaybook,
  createSession,
  getAttentionItem,
  getImprovementTask,
  getSessionById,
  incrementAutopilotCounter,
  listAttentionItems,
  listAutopilotAudit,
  newTaskHoldKey,
  patchImprovementTask,
  patchSession,
  readMetadataValue,
  setProjectMaxParallelSessions,
  setSessionPlan,
  transitionSessionStatus,
  writeMetadataValue
} from "@/lib/mock-db";
import { buildAgentHostBundle } from "./agent-host-build";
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
  resetBackgroundJobsForTests();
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

  it.each<[string, (id: string) => void, object]>([
    ["\"Not now\"", (id) => void holdTasksForBudget(PROJECT, [id]), { startApproval: undefined }],
    ["a refusal", (id) => declineTasks([id]), { dispatchState: "declined", startApproval: undefined }],
    ["a yes to other words", (id) => void patchImprovementTask(id, { startApproval: { text: "new", by: "person", unused: true } }), { startApproval: { text: "new", unused: true } }],
    ["the operator's yes to the same words", (id) => void patchImprovementTask(id, { startApproval: { text: "t", by: "operator", unused: true } }), { startApproval: { by: "operator" } }],
    ["a yes under another policy", (id) => void patchImprovementTask(id, { startApproval: { text: "t", by: "person", policy: "later", unused: true } }), { startApproval: { policy: "later" } }]
  ])("leaves %s that came while its plan waited as it is", async (_name, answer, left) => {
    setBackgroundJobCapsProvider(() => ({ general: 1, plan: 1 }));
    let finish = () => {};
    const first = vi.fn(() => new Promise<never>((resolve) => (finish = () => resolve({ ok: true, text: answerText() } as never))));
    const [ahead, waiting] = [task(), task()];
    patchImprovementTask(waiting.id, { startApproval: { text: "t", by: "person", unused: true } });
    const running = launchBatch(PROJECT, [ahead], { planRunner: first, startAgent });
    await vi.waitFor(() => expect(first).toHaveBeenCalled(), 20_000);
    const behind = launchBatch(PROJECT, [getImprovementTask(waiting.id)!], deps);
    await vi.waitFor(() => expect(getImprovementTask(waiting.id)!.startApproval?.unused).toBeUndefined(), 20_000);
    holdNewTasks(PROJECT, "rework");
    answer(waiting.id);
    finish();
    expect(await behind).toMatchObject({ status: "waiting", code: "tasks_held" });
    await running;
    const { startApproval, dispatchState } = getImprovementTask(waiting.id)!;
    expect({ startApproval, dispatchState }).toMatchObject(left);
  });

  it("refuses a batch whose plan still waited for another when the switch was set, and gives its approval back", async () => {
    setBackgroundJobCapsProvider(() => ({ general: 1, plan: 1 }));
    let finish = () => {};
    const first = vi.fn(() => new Promise<never>((resolve) => (finish = () => resolve({ ok: true, text: answerText() } as never))));
    const [ahead, waiting] = [task(), task()];
    patchImprovementTask(waiting.id, { startApproval: { text: "t", by: "person", unused: true } });
    const running = launchBatch(PROJECT, [ahead], { planRunner: first, startAgent });
    await vi.waitFor(() => expect(first).toHaveBeenCalled(), 20_000);
    const behind = launchBatch(PROJECT, [getImprovementTask(waiting.id)!], deps);
    await vi.waitFor(() => expect(getImprovementTask(waiting.id)!.startApproval?.unused).toBeUndefined(), 20_000);
    holdNewTasks(PROJECT, "rework");
    finish();
    expect(await behind).toMatchObject({ status: "waiting", code: "tasks_held" });
    // Its run ends without a failure that somebody would be told of.
    expect(listRuns(PROJECT).filter((run) => run.templateKey === "change-delivery" && run.finishedAt).map((run) => run.status)).toEqual(["cancelled"]);
    // The one whose turn had come is finished.
    await running;
    expect(getImprovementTask(ahead.id)!.dispatchSessionId).toBeTruthy();
    expect(plan).not.toHaveBeenCalled();
    expect(failureCount("task", waiting.id)).toBe(0);
    expect(getImprovementTask(waiting.id)).toMatchObject({ status: "queued", startApproval: { text: "t", by: "person", unused: true } });
    expect(getImprovementTask(waiting.id)!.dispatchAttempts ?? 0).toBe(0);
    expect(listAutopilotAudit(PROJECT, 200).some((entry) => entry.summary.startsWith("Could not plan") && entry.summary.includes(waiting.id))).toBe(false);
  });

  it("lists who set it and who released it, and a release of nothing not at all", () => {
    const entries = () => listAutopilotAudit(PROJECT, 200).filter((entry) => entry.ruleId === "new_tasks_hold").map(({ summary, actor, kind }) => ({ summary, actor, kind }));
    releaseNewTasks(PROJECT, "u-admin");
    expect(entries()).toEqual([]);
    holdNewTasks(PROJECT, "rework", "u-admin");
    releaseNewTasks(PROJECT, "u-dev");
    expect(entries().sort((a, b) => a.actor.localeCompare(b.actor))).toEqual([
      { summary: "Put new tasks on hold", actor: "u-admin", kind: "recorded" },
      { summary: "Released the hold on new tasks", actor: "u-dev", kind: "recorded" }
    ]);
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

describe("going back to a version without the switch", () => {
  /** What an earlier version sees: no switch. Its passes know only the holds on the tasks. */
  const withoutTheSwitch = async () => {
    const stored = readMetadataValue(newTaskHoldKey(PROJECT))!;
    writeMetadataValue(newTaskHoldKey(PROJECT), "");
    await wholePass();
    return () => writeMetadataValue(newTaskHoldKey(PROJECT), stored);
  };
  const wholePass = async () => {
    await pass();
    await waitForPlanningForTests();
  };
  const holdOf = (id: string) => ({ until: getImprovementTask(id)!.holdUntil, reason: getImprovementTask(id)!.holdReason });
  const started = (id: string) => Boolean(getImprovementTask(id)!.dispatchSessionId);

  beforeEach(() => {
    clearBusyProject();
    clearQueuedTasks();
    setPolicy("autonomous");
    setProjectMaxParallelSessions(PROJECT, 6);
  });

  it("holds the queue there, and gives back each task's own hold when the switch is released", async () => {
    const [free, heldLong, heldShort] = [task(), task(), task()];
    const [long, short] = [inDays(9), inDays(1)];
    patchImprovementTask(heldLong.id, { holdUntil: long, holdReason: "spend" });
    patchImprovementTask(heldShort.id, { holdUntil: short, holdReason: "failure" });
    holdNewTasks(PROJECT, "rework");
    expect(holdTasksForRollback(PROJECT)).toEqual({ held: 3, missed: 0, plansOpen: 0 });
    // A second run changes nothing and forgets no earlier hold.
    expect(holdTasksForRollback(PROJECT)).toEqual({ held: 3, missed: 0, plansOpen: 0 });
    const backAgain = await withoutTheSwitch();
    expect([free, heldLong, heldShort].map((entry) => started(entry.id))).toEqual([false, false, false]);
    backAgain();
    releaseNewTasks(PROJECT);
    expect([free, heldLong, heldShort].map((entry) => holdOf(entry.id))).toEqual([{ until: undefined, reason: undefined }, { until: long, reason: "spend" }, { until: short, reason: "failure" }]);
    await wholePass();
    expect([free, heldLong, heldShort].map((entry) => started(entry.id))).toEqual([true, false, false]);
  });

  it("keeps the queue held for the rollback when the switch is set again, and gives the holds back on release", async () => {
    const [free, heldLong] = [task(), task()];
    const long = inDays(9);
    patchImprovementTask(heldLong.id, { holdUntil: long, holdReason: "spend" });
    holdNewTasks(PROJECT, "rework");
    holdTasksForRollback(PROJECT);
    holdNewTasks(PROJECT, "again");
    expect([free, heldLong].map((entry) => holdOf(entry.id).until)).toEqual([ROLLBACK_HOLD_UNTIL, ROLLBACK_HOLD_UNTIL]);
    const backAgain = await withoutTheSwitch();
    expect(started(free.id)).toBe(false);
    backAgain();
    releaseNewTasks(PROJECT);
    expect([free, heldLong].map((entry) => holdOf(entry.id).until)).toEqual([undefined, long]);
  });

  it("leaves a hold that the earlier version or a person changed meanwhile", () => {
    const [changed, ended] = [task(), task()];
    patchImprovementTask(changed.id, { holdUntil: inDays(2), holdReason: "spend" });
    holdNewTasks(PROJECT, "rework");
    holdTasksForRollback(PROJECT);
    const other = inDays(3);
    patchImprovementTask(changed.id, { holdUntil: other, holdReason: "failure" });
    patchImprovementTask(ended.id, { holdUntil: undefined, holdReason: undefined });
    releaseNewTasks(PROJECT);
    expect([holdOf(changed.id), holdOf(ended.id)]).toEqual([{ until: other, reason: "failure" }, { until: undefined, reason: undefined }]);
  });

  describe("a hold that is set while the rollback's is on", () => {
    const hour = 3_600_000;
    /** A task being planned at the rollback step: it carries the rollback's hold into the session its plan becomes. */
    const planned = (own?: string) => {
      const queued = task();
      patchImprovementTask(queued.id, { dispatchState: "planning", ...(own ? { holdUntil: own, holdReason: "spend" } : {}) });
      holdNewTasks(PROJECT, "rework");
      holdTasksForRollback(PROJECT);
      patchImprovementTask(queued.id, { dispatchState: undefined });
      return { id: queued.id, session: approvedSession([queued.id]) };
    };
    const expectHold = (id: string, reason: string, hours: number) => {
      expect(holdOf(id).until).toBe(ROLLBACK_HOLD_UNTIL);
      releaseNewTasks(PROJECT);
      const { until, reason: why } = holdOf(id);
      expect(why).toBe(reason);
      expect(Math.abs(Date.parse(until!) - Date.now() - hours * hour)).toBeLessThan(hour);
    };

    it("counts from the release on when a person rejected the plan", () => {
      const { id, session } = planned();
      expect(releaseRejectedSession(session, "u-admin")).toBe(true);
      expectHold(id, "rejected_plan", 24);
    });

    it("counts from the release on when the session failed", () => {
      const { id, session } = planned();
      transitionSessionStatus(session, "executing");
      transitionSessionStatus(session, "failed", { errorSummary: "Build broke" });
      onSessionFailed(session);
      const { until } = holdOf(id);
      expect(until).toBe(ROLLBACK_HOLD_UNTIL);
      releaseNewTasks(PROJECT);
      expect(holdOf(id)).toEqual({ until: expect.stringMatching(/^2\d{3}-/), reason: "failure" });
    });

    it("gives way to the task's own earlier hold when that one ends later", () => {
      const own = inDays(9);
      const { id, session } = planned(own);
      releaseRejectedSession(session, "u-admin");
      releaseNewTasks(PROJECT);
      expect(holdOf(id)).toEqual({ until: own, reason: "spend" });
    });

    it("counts a failed launch once, and holds its task after the release", () => {
      const queued = task();
      holdNewTasks(PROJECT, "rework");
      holdTasksForRollback(PROJECT);
      holdAfterFailedLaunch([queued.id]);
      expect(getImprovementTask(queued.id)!.dispatchAttempts).toBe(1);
      // The hold it now has of its own stops a second count, as without the rollback step.
      holdAfterFailedLaunch([queued.id]);
      expect(getImprovementTask(queued.id)!.dispatchAttempts).toBe(1);
      expect(holdOf(queued.id).until).toBe(ROLLBACK_HOLD_UNTIL);
      releaseNewTasks(PROJECT);
      expect(holdOf(queued.id)).toEqual({ until: expect.stringMatching(/^2\d{3}-/), reason: "failure" });
    });

    it("does not shorten the task's own hold when an earlier version wrote a shorter one over the rollback's", () => {
      const [held, free] = [task(), task()];
      const own = inDays(9);
      patchImprovementTask(held.id, { holdUntil: own, holdReason: "rejected_plan" });
      holdNewTasks(PROJECT, "rework");
      holdTasksForRollback(PROJECT);
      const short = inDays(1);
      for (const { id } of [held, free]) patchImprovementTask(id, { holdUntil: short, holdReason: "spend" });
      releaseNewTasks(PROJECT);
      expect([holdOf(held.id), holdOf(free.id)]).toEqual([{ until: own, reason: "rejected_plan" }, { until: short, reason: "spend" }]);
    });

    it("keeps the longest hold when the rollback step runs again after an earlier version wrote a shorter one", () => {
      const [held, ended] = [task(), task()];
      const own = inDays(9);
      for (const { id } of [held, ended]) patchImprovementTask(id, { holdUntil: own, holdReason: "rejected_plan" });
      holdNewTasks(PROJECT, "rework");
      holdTasksForRollback(PROJECT);
      patchImprovementTask(held.id, { holdUntil: inDays(1), holdReason: "failure" });
      patchImprovementTask(ended.id, { holdUntil: undefined, holdReason: undefined });
      holdTasksForRollback(PROJECT);
      releaseNewTasks(PROJECT);
      expect([holdOf(held.id), holdOf(ended.id)]).toEqual([{ until: own, reason: "rejected_plan" }, { until: undefined, reason: undefined }]);
    });

    it("does not bring back a hold that was ended meanwhile", () => {
      const held = task();
      patchImprovementTask(held.id, { holdUntil: inDays(9), holdReason: "rejected_plan" });
      holdNewTasks(PROJECT, "rework");
      holdTasksForRollback(PROJECT);
      patchImprovementTask(held.id, { holdUntil: undefined, holdReason: undefined });
      releaseNewTasks(PROJECT);
      expect(holdOf(held.id)).toEqual({ until: undefined, reason: undefined });
    });
  });

  it("lists what an answer can start on an earlier version: held tasks at the failure limit and open questions", async () => {
    const [failed, blocked, fresh] = [task(), task(), task()];
    patchImprovementTask(failed.id, { dispatchAttempts: 9 });
    patchImprovementTask(blocked.id, { dispatchAttempts: 9, dispatchState: "blocked" });
    const { item } = requestDecision({ projectId: PROJECT, dedupeKey: `escalate:task:${blocked.id}`, title: "Work keeps failing", question: "?", context: "", options: [{ id: "approve", label: "Try again", description: "" }], ruleId: "escalation", action: { type: "dispatch_tasks", taskIds: [blocked.id] } });
    holdNewTasks(PROJECT, "rework");
    holdTasksForRollback(PROJECT);
    expect(rollbackQuestions(PROJECT)).toEqual({ atFailureLimit: [failed.id], open: [item.id] });
    // Why the list matters: without the switch the failed one is asked about although it is held, and the free one is not.
    const backAgain = await withoutTheSwitch();
    backAgain();
    const about = (id: string) => listAttentionItems({ projectIds: [PROJECT] }).some((entry) => entry.status === "open" && entry.decision?.action.type === "dispatch_tasks" && entry.decision.action.taskIds.includes(id));
    expect([about(failed.id), about(fresh.id)]).toEqual([true, false]);
  });

  it("changes nothing while the switch is off", () => {
    const free = task();
    expect(holdTasksForRollback(PROJECT)).toBeUndefined();
    expect(holdOf(free.id).until).toBeUndefined();
  });

  it("says when a plan is still being written, whose task an earlier version would queue again", () => {
    const [marked, planning, asked] = [task(), task(), task()];
    patchImprovementTask(marked.id, { dispatchState: "planning" });
    const sessionFor = (id: string) => {
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "x" });
      patchSession(session.id, { dispatchedTaskIds: [id] });
      patchImprovementTask(id, { status: "testing", dispatchSessionId: session.id });
      return session.id;
    };
    sessionFor(planning.id);
    const waiting = sessionFor(asked.id);
    requestDecision({ projectId: PROJECT, dedupeKey: `plan:${waiting}`, title: "p", question: "?", context: "", options: [], ruleId: "x", action: { type: "approve_plan", sessionId: waiting } });
    holdNewTasks(PROJECT, "rework");
    expect(holdTasksForRollback(PROJECT)).toEqual({ held: 1, missed: 0, plansOpen: 2 });
  });

  it("is one command for the operator, which ends by itself", () => {
    const bundle = buildAgentHostBundle();
    try {
      const run = () => spawnSync(process.execPath, [bundle.holdForRollback], { encoding: "utf8", env: process.env, timeout: 60_000 });
      const free = task();
      expect(run()).toMatchObject({ status: 0, stdout: expect.stringContaining("No project holds new tasks") });
      expect(holdOf(free.id).until).toBeUndefined();
      holdNewTasks(PROJECT, "rework");
      expect(run()).toMatchObject({ status: 0, stdout: expect.stringContaining(`${PROJECT}: 1 queued task(s) held.`) });
      patchImprovementTask(free.id, { dispatchAttempts: 9 });
      const { stdout } = run();
      expect(stdout).toContain(`1 held task(s) at the failure limit: ${free.id}.`);
      expect(stdout).toContain("the operator account answers none of these questions");
      expect(stdout).not.toContain(free.description);
      expect(holdOf(free.id).until).toBe(ROLLBACK_HOLD_UNTIL);
      patchImprovementTask(free.id, { dispatchState: "planning" });
      expect(run()).toMatchObject({ status: 2, stdout: expect.stringContaining("NOT YET: 1 task(s) have a plan") });
      // The host updater's rollback: every project holds new tasks afterwards, the ones that did not before included.
      releaseNewTasks(PROJECT);
      patchImprovementTask(free.id, { dispatchState: undefined });
      const holdAll = spawnSync(process.execPath, [bundle.holdForRollback, "--hold-all"], { encoding: "utf8", env: process.env, timeout: 60_000 });
      expect(holdAll).toMatchObject({ status: 0, stdout: expect.stringContaining(`${PROJECT}: new tasks are now held.`) });
      expect(areNewTasksHeld(PROJECT)).toBe(true);
      // The line the host updater waits for before it starts a version; without --hold-all it is never printed.
      expect(holdAll.stdout).toMatch(/^HOLD-ALL-OK [1-9][0-9]*$/m);
      expect(run().stdout).not.toContain("HOLD-ALL-OK");
      expect(holdOf(free.id).until).toBe(ROLLBACK_HOLD_UNTIL);
      // The operator's record of a commit the app may move main over (lib/auto-update/main-move.ts), bundled the same way.
      const commit = "c".repeat(40);
      const recorded = spawnSync(process.execPath, [bundle.recordMainCommit, PROJECT, commit, "a", "hand", "fix"], { encoding: "utf8", env: process.env, timeout: 60_000 });
      expect(recorded).toMatchObject({ status: 0, stdout: expect.stringContaining(`${PROJECT}: recorded ${commit}`) });
      expect(listOperatorCommits(PROJECT)).toEqual([expect.objectContaining({ commit, note: "a hand fix" })]);
      expect(spawnSync(process.execPath, [bundle.recordMainCommit, PROJECT, "abc", "x"], { encoding: "utf8", env: process.env, timeout: 60_000 }).status).toBe(1);
      expect(spawnSync(process.execPath, [bundle.recordMainCommit, PROJECT], { encoding: "utf8", env: process.env, timeout: 60_000 }).status).toBe(64);
      // The host updater's question to the door to main, bundled the same way: a commit it cannot read waits, and never
      // prints the line that lets an update start; anything malformed is no answer at all.
      const door = (...args: string[]) => spawnSync(process.execPath, [bundle.hostUpdateDoor, ...args], { encoding: "utf8", env: process.env, timeout: 60_000 });
      const waits = door(PROJECT, "a".repeat(40), "b".repeat(40));
      expect(waits).toMatchObject({ status: 2, stdout: expect.stringMatching(new RegExp(`^DOOR-WAITS ${"b".repeat(40)}\n- `)) });
      expect(waits.stdout).not.toContain("DOOR-ALLOWED");
      expect(door(PROJECT, "a".repeat(40)).status).toBe(1);
      expect(door("not a project", "a".repeat(40), "b".repeat(40)).status).toBe(1);
    } finally {
      bundle.remove();
    }
  }, 120_000);
});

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
