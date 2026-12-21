import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { startOrQueueSession } from "@/lib/autonomy/dispatcher";
import { failureCount } from "@/lib/autonomy/guards";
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
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession } from "./autonomy-helpers";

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
    expect(await pass(limited)).toMatchObject({ code: "usage_limit" });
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
    expect(plan).toHaveBeenCalledTimes(1);
  });
});
