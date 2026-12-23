import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { holdAfterFailedLaunch, queuedTasksFor, releaseInterruptedPlans, startOrQueueSession, waitForPlanningForTests } from "@/lib/autonomy/dispatcher";
import { estimateSessionCostUsd, failureCount, projectSpend } from "@/lib/autonomy/guards";
import { isProjectLocked } from "@/lib/dispatch/lock";
import { runProjectPass } from "@/lib/dispatch/pass";
import { usageLimitedUntil } from "@/lib/dispatch/usage-limit";
import {
  createImprovementTaskFromPlaybook,
  createSession,
  getImprovementTask,
  getSessionById,
  patchImprovementTask,
  patchSession,
  setProjectMaxParallelSessions,
  setSessionPlan
} from "@/lib/mock-db";
import { planningSlots, releasePlanning, reservePlanning } from "@/lib/parallel/capacity";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, setPolicy } from "./autonomy-helpers";

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs", alreadyRunning: false }));
const plan = vi.fn(async () => ({ ok: true, text: JSON.stringify({ summary: "s", steps: ["Edit lib/a.ts"], newRepositories: [], filesToModify: 1, testSuites: 1, assumptions: [] }) }) as never);
const task = (title: string) => createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: title, title, detail: "d", recommendation: title })!;
const pass = (planRunner = plan) => runProjectPass(PROJECT, { deps: { planRunner, startAgent } });

function approved(prompt = "Change lib/z/x.ts") {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: prompt });
  setSessionPlan(session.id, "Steps:\n1. Do it");
  return session.id;
}

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  startAgent.mockClear();
  plan.mockClear();
});

const heldGates: Array<() => void> = [];

// A pass plans in the background: nothing it started may write into the next test's database.
afterEach(async () => {
  heldGates.splice(0).forEach((release) => release());
  await waitForPlanningForTests();
});

/** A plan runner that waits until `release` is called (afterEach releases it if a test fails first). */
function heldPlan() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  heldGates.push(() => release());
  const runner = vi.fn(async (...args: unknown[]) => {
    await gate;
    return (plan as (...a: unknown[]) => Promise<never>)(...args);
  });
  return { runner: runner as unknown as typeof plan, release: () => release(), calls: () => runner.mock.calls.length };
}

describe("a dispatcher pass", () => {
  it("says nothing is queued, and reports the queue depth", async () => {
    expect(await pass()).toMatchObject({ code: "nothing_queued", queueDepth: 0 });
  });

  it("says why queued work waits", async () => {
    setProjectMaxParallelSessions(PROJECT, 1);
    executingSession({ idle: false });
    task("Tidy lib/a.ts");
    expect(await pass()).toMatchObject({ code: "no_free_slot", queueDepth: 1 });
  });

  it("starts a waiting session and dispatches queued work", async () => {
    const id = approved();
    patchSession(id, { autoStart: true, areas: ["lib/z"] });
    task("Tidy lib/a.ts");
    const outcome = await pass();
    expect(outcome).toMatchObject({ code: "dispatched", startedSessionIds: [id] });
    await waitForPlanningForTests();
    expect(startAgent).toHaveBeenCalledTimes(2);
  });

  it("waits out a failed start instead of retrying on every pass, unless a person asks", async () => {
    const id = approved();
    patchSession(id, { autoStart: true });
    const failing = vi.fn(async () => ({ ok: false as const, reason: "Claude is not signed in" }));
    const run = (force = false) => runProjectPass(PROJECT, { deps: { startAgent: failing }, force });
    expect(await run()).toMatchObject({ code: "start_failed" });
    expect((await run())?.wakeAt).toBeInstanceOf(Date);
    expect(failing).toHaveBeenCalledTimes(1);
    await run(true);
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it("waits for a used-up subscription and counts nothing against the task", async () => {
    const queued = task("Tidy lib/a.ts");
    const limited = vi.fn(async () => ({ ok: false, code: "claude_error", reason: "Claude AI usage limit reached" }) as never);
    // The pass plans in the background: the limit is known once the plan has failed.
    expect(await pass(limited)).toMatchObject({ code: "dispatched" });
    await waitForPlanningForTests();
    expect(usageLimitedUntil()).toBeInstanceOf(Date);
    expect(getImprovementTask(queued.id)?.dispatchAttempts ?? 0).toBe(0);
    expect(failureCount("task", queued.id)).toBe(0);

    expect(await pass()).toMatchObject({ code: "usage_limit", wakeAt: usageLimitedUntil() });
    expect(plan).not.toHaveBeenCalled();
  });

  it("never starts a session twice", async () => {
    const id = approved();
    let finish: () => void = () => undefined;
    const slow = vi.fn(() => new Promise<{ ok: true; runtimeSessionId: string; alreadyRunning: boolean }>((resolve) => {
      finish = () => resolve({ ok: true, runtimeSessionId: "r", alreadyRunning: false });
    }));
    const first = startOrQueueSession(id, { startAgent: slow });
    expect(await startOrQueueSession(id, { startAgent: slow })).toBe("started");
    finish();
    await first;
    expect(slow).toHaveBeenCalledTimes(1);
    expect(getSessionById(id)?.autoStart).toBe(false);
  });

  it("counts a batch being planned against the global cap of other projects", () => {
    const before = planningSlots(PROJECT);
    reservePlanning("p-elsewhere");
    reservePlanning("p-elsewhere");
    reservePlanning("p-elsewhere");
    reservePlanning("p-elsewhere");
    expect(planningSlots(PROJECT)).toBe(0);
    for (let index = 0; index < 4; index += 1) releasePlanning("p-elsewhere");
    expect(planningSlots(PROJECT)).toBe(before);
  });

  it("lets an approved decision and a running pass take turns", async () => {
    const queued = task("Tidy lib/a.ts");
    const { dispatchApprovedTasks } = await import("@/lib/autonomy/dispatcher");
    patchImprovementTask(queued.id, { spendApprovedAt: new Date().toISOString() });
    const [, second] = await Promise.all([pass(), dispatchApprovedTasks([queued.id], { planRunner: plan, startAgent })]);
    expect(second).toMatchObject({ status: "idle" });
    await waitForPlanningForTests();
    expect(plan).toHaveBeenCalledTimes(1);
  });
});

describe("planning outside the dispatch lock (it-797)", () => {
  it("lets go of the lock while a batch is planned, so an approved session starts meanwhile", async () => {
    const queued = task("Tidy lib/a.ts");
    const held = heldPlan();
    expect(await pass(held.runner)).toMatchObject({ code: "dispatched" });
    // The lock's entry goes a tick after the pass returns; the plan is still held.
    await vi.waitFor(() => expect(isProjectLocked(PROJECT)).toBe(false));
    expect(held.calls()).toBeLessThanOrEqual(1);
    expect(getImprovementTask(queued.id)?.dispatchState).toBe("planning");
    expect(queuedTasksFor(PROJECT).map((each) => each.id)).not.toContain(queued.id);

    const id = approved();
    patchSession(id, { autoStart: true, areas: ["lib/z"] });
    expect(await pass(held.runner)).toMatchObject({ startedSessionIds: [id] });

    held.release();
    await waitForPlanningForTests();
    const after = getImprovementTask(queued.id);
    expect(after?.dispatchSessionId).toBeTruthy();
    expect(after?.dispatchState).toBeUndefined();
    expect(held.calls()).toBe(1);
  });

  it("never plans the same tasks twice, from a second pass or an approved decision", async () => {
    const queued = task("Tidy lib/a.ts");
    patchImprovementTask(queued.id, { spendApprovedAt: new Date().toISOString() });
    const held = heldPlan();
    await pass(held.runner);
    await pass(held.runner);
    const { dispatchApprovedTasks } = await import("@/lib/autonomy/dispatcher");
    expect(await dispatchApprovedTasks([queued.id], { planRunner: held.runner, startAgent })).toMatchObject({ status: "idle" });
    held.release();
    await waitForPlanningForTests();
    expect(held.calls()).toBe(1);
  });

  it("keeps the areas of a batch being planned from another batch", async () => {
    task("Tidy lib/a.ts");
    const held = heldPlan();
    await pass(held.runner);
    task("Rename a helper in lib/a.ts");
    expect(await pass(held.runner)).toMatchObject({ code: "area_conflict" });
    held.release();
    await waitForPlanningForTests();
    expect(held.calls()).toBe(1);
  });

  // The plan step catches a crashed planner (makePlan) and holds the tasks itself: the mark must still go, counted once.
  it("gives the tasks back when the planner crashes, held for the backoff with one attempt counted", async () => {
    const queued = task("Tidy lib/a.ts");
    const throwing = vi.fn(async () => {
      throw new Error("planner crashed");
    }) as unknown as typeof plan;
    await pass(throwing);
    await waitForPlanningForTests();
    const after = getImprovementTask(queued.id);
    expect(after?.status).toBe("queued");
    expect(after?.dispatchState).toBeUndefined();
    expect(after?.dispatchSessionId).toBeUndefined();
    // Held, so the next pass does not plan it again at once; counted once, not by both the plan and the launch.
    expect(after?.holdUntil && after.holdUntil > new Date().toISOString()).toBe(true);
    expect(after?.dispatchAttempts).toBe(1);
    expect(await pass(throwing)).not.toMatchObject({ code: "dispatched" });
    expect(throwing).toHaveBeenCalledTimes(1);
  });

  it("counts approved work being planned against the session limit", async () => {
    const queued = task("Tidy lib/a.ts");
    patchImprovementTask(queued.id, { spendApprovedAt: new Date().toISOString() });
    const before = planningSlots(PROJECT);
    const held = heldPlan();
    const { dispatchApprovedTasks } = await import("@/lib/autonomy/dispatcher");
    const answer = dispatchApprovedTasks([queued.id], { planRunner: held.runner, startAgent });
    // Taken at once, under the lock, not a step later.
    await Promise.resolve();
    expect(planningSlots(PROJECT)).toBe(before - 1);
    // A pass meanwhile sees the slot as taken.
    setProjectMaxParallelSessions(PROJECT, 1);
    task("Tidy lib/q/b.ts");
    expect(await pass(held.runner)).toMatchObject({ code: "no_free_slot" });
    held.release();
    await answer;
    await waitForPlanningForTests();
    expect(held.calls()).toBe(1);
  });

  it("merges a later duplicate into a task being planned", async () => {
    const title = "Retry the branch push in lib/a.ts when GitHub returns a server error";
    const first = task(title);
    const held = heldPlan();
    await pass(held.runner);
    expect(getImprovementTask(first.id)?.dispatchState).toBe("planning");
    // Reported again in other words (an identical title is not queued at all).
    const duplicate = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "another-run", title: `${title} code`, detail: "d", recommendation: title })!;
    await pass(held.runner);
    expect(getImprovementTask(duplicate.id)).toMatchObject({ status: "rejected", mergedIntoTaskId: first.id });
    held.release();
    await waitForPlanningForTests();
    expect(held.calls()).toBe(1);
  });

  it("acts on an approved decision even when a restart left a planning mark on its task", async () => {
    const queued = task("Tidy lib/a.ts");
    patchImprovementTask(queued.id, { dispatchState: "planning", spendApprovedAt: new Date().toISOString() });
    const { dispatchApprovedTasks } = await import("@/lib/autonomy/dispatcher");
    expect(await dispatchApprovedTasks([queued.id], { planRunner: plan, startAgent })).toMatchObject({ status: "dispatched" });
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it("holds the tasks of a failed launch once, and counts nothing they are already held for", () => {
    const queued = task("Tidy lib/a.ts");
    holdAfterFailedLaunch([queued.id]);
    const held = getImprovementTask(queued.id)!;
    expect(held.dispatchAttempts).toBe(1);
    expect(held.holdUntil! > new Date().toISOString()).toBe(true);
    expect(failureCount("task", queued.id)).toBe(1);
    holdAfterFailedLaunch([queued.id]);
    expect(getImprovementTask(queued.id)?.dispatchAttempts).toBe(1);
  });

  it("counts batches still being planned in the spend check", async () => {
    const estimate = estimateSessionCostUsd(PROJECT);
    // Room for one more session today, not two.
    setPolicy("balanced", { spend: { dailyUsd: Math.floor(projectSpend(PROJECT).todayUsd + estimate * 1.9), monthlyUsd: 1_000_000 } });
    task("Tidy lib/a.ts");
    const held = heldPlan();
    expect(await pass(held.runner)).toMatchObject({ code: "dispatched" });
    task("Tidy lib/q/b.ts");
    expect(await pass(held.runner)).toMatchObject({ code: "spend_limit" });
    held.release();
    await waitForPlanningForTests();
    expect(held.calls()).toBe(1);
  });

  it("clears a planning mark that no batch owns (left by a restart) and plans the task again", async () => {
    const queued = task("Tidy lib/a.ts");
    patchImprovementTask(queued.id, { dispatchState: "planning" });
    expect(await pass()).toMatchObject({ code: "dispatched" });
    await waitForPlanningForTests();
    expect(plan).toHaveBeenCalledTimes(1);
    expect(getImprovementTask(queued.id)?.dispatchSessionId).toBeTruthy();
    expect(getImprovementTask(queued.id)?.dispatchState).toBeUndefined();
  });

  it("does not close a session as interrupted while its batch is still being planned", async () => {
    const queued = task("Tidy lib/a.ts");
    let finish: () => void = () => undefined;
    const slowStart = vi.fn(
      () =>
        new Promise<{ ok: true; runtimeSessionId: string; alreadyRunning: boolean }>((resolve) => {
          finish = () => resolve({ ok: true, runtimeSessionId: "r", alreadyRunning: false });
        })
    );
    await runProjectPass(PROJECT, { deps: { planRunner: plan, startAgent: slowStart } });
    await vi.waitFor(() => expect(slowStart).toHaveBeenCalled());
    const sessionId = getImprovementTask(queued.id)!.dispatchSessionId!;
    expect(sessionId).toBeTruthy();
    expect(releaseInterruptedPlans(PROJECT, new Date(Date.now() + 60 * 60_000))).not.toContain(sessionId);
    finish();
    await waitForPlanningForTests();
    expect(getSessionById(sessionId)?.status).not.toBe("failed");
  });
});

describe("pausing new work for a project", () => {
  it("plans nothing and starts no approved session while paused, and both happen once the pause ends", async () => {
    const { pauseDispatch, resumeDispatch } = await import("@/lib/dispatch/pause");
    const id = approved();
    patchSession(id, { autoStart: true, areas: ["lib/z"] });
    const queued = task("Tidy lib/a.ts");
    pauseDispatch(PROJECT, "repository cleanup", "u-admin");
    expect(await pass()).toMatchObject({ code: "paused", startedSessionIds: [] });
    await waitForPlanningForTests();
    expect(plan).not.toHaveBeenCalled();
    expect(startAgent).not.toHaveBeenCalled();
    expect(getImprovementTask(queued.id)?.dispatchState).toBeUndefined();

    resumeDispatch(PROJECT);
    expect(await pass()).toMatchObject({ code: "dispatched", startedSessionIds: [id] });
    await waitForPlanningForTests();
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it("keeps an approved session waiting instead of starting it, and says why", async () => {
    const { pauseDispatch, PAUSED_WAIT_REASON } = await import("@/lib/dispatch/pause");
    const id = approved();
    pauseDispatch(PROJECT, "repository cleanup");
    expect(await startOrQueueSession(id, { startAgent })).toBe("waiting");
    expect(startAgent).not.toHaveBeenCalled();
    expect(getSessionById(id)).toMatchObject({ status: "approved", autoStart: true, waitReason: PAUSED_WAIT_REASON });
  });

  it("leaves the tasks of an approved dispatch decision queued", async () => {
    const { pauseDispatch } = await import("@/lib/dispatch/pause");
    const { dispatchApprovedTasks } = await import("@/lib/autonomy/dispatcher");
    const queued = task("Tidy lib/a.ts");
    pauseDispatch(PROJECT, "repository cleanup");
    expect(await dispatchApprovedTasks([queued.id], { planRunner: plan, startAgent })).toMatchObject({ status: "waiting", code: "paused" });
    expect(plan).not.toHaveBeenCalled();
    expect(getImprovementTask(queued.id)).toMatchObject({ status: "queued" });
    expect(getImprovementTask(queued.id)?.dispatchSessionId).toBeUndefined();
  });

  it("pauses only the project it is set for", async () => {
    const { pauseDispatch } = await import("@/lib/dispatch/pause");
    task("Tidy lib/a.ts");
    pauseDispatch("p-elsewhere", "another project's cleanup");
    expect(await pass()).toMatchObject({ code: "dispatched" });
    await waitForPlanningForTests();
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it("treats a stored pause it cannot read as paused (fails closed)", async () => {
    const { isDispatchPaused } = await import("@/lib/dispatch/pause");
    const { writeMetadataValue } = await import("@/lib/mock-db");
    writeMetadataValue(`dispatch_paused:${PROJECT}`, "{not json");
    expect(isDispatchPaused(PROJECT)).toBe(true);
    writeMetadataValue(`dispatch_paused:${PROJECT}`, "");
    expect(isDispatchPaused(PROJECT)).toBe(false);
  });
});
