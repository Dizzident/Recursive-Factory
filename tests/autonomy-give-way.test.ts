/** A plan that waits to start while it holds back more urgent work raises "Let it give way?" and is only released on a yes. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

// Switches that make one input of the eligibility check unreadable.
const broken = vi.hoisted(() => ({ on: false, cleanup: false }));
vi.mock("@/lib/session-workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session-workspace")>();
  return {
    ...actual,
    cleanupSessionWorktree: (...args: Parameters<typeof actual.cleanupSessionWorktree>) => {
      if (broken.cleanup) throw new Error("cleanup failed");
      return actual.cleanupSessionWorktree(...args);
    }
  };
});
vi.mock("@/lib/parallel/capacity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/parallel/capacity")>();
  return {
    ...actual,
    plansWaitingForArea: (projectId: string) => {
      if (broken.on) throw new Error("unreadable");
      return actual.plansWaitingForArea(projectId);
    }
  };
});

import { RELEASE_UNCHANGED_OUTCOME } from "@/lib/autonomy/continuations";
import { answerDecision } from "@/lib/autonomy/decisions";
import { BACKFILLS_PER_WAITING_PLAN, dispatchProject, getWaitingBatches, GIVE_WAY_AFTER_MS, OWNER_REPLAN_HOLD_MS, REJECTION_HOLD_MS, releaseRejectedSession, releaseWaitingPlan, startOrQueueSession, onSessionFailed } from "@/lib/autonomy/dispatcher";
import { failureCount, recordFailure } from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { pauseDispatch, resumeDispatch } from "@/lib/dispatch/pause";
import {
  answerDecisionItem,
  createDecisionItem,
  createImprovementTaskFromPlaybook,
  createProject,
  deleteProjectWithOptions,
  getAutopilotCounter,
  createSession,
  inviteUser,
  getImprovementTask,
  getSessionById,
  incrementAutopilotCounter,
  listAttentionItems,
  listAutopilotAudit,
  patchImprovementTask,
  patchSession,
  setProjectMaxParallelSessions,
  setSessionPlan,
  transitionSessionStatus
} from "@/lib/mock-db";
import { releaseSlot, reserveSlot } from "@/lib/parallel/capacity";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, setPolicy } from "./autonomy-helpers";

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs-1", alreadyRunning: false }));
const planRunner = async () =>
  ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Work"], newRepositories: [], filesToModify: 1, changedPaths: ["lib/scheduler.ts"], testSuites: 1, assumptions: [] }) }) as never;
const admin = { id: "u-admin", role: "admin" as const };
let counter = 0;

function task(priority: number, change = "Change lib/scheduler.ts", ownerPlaybookId?: string) {
  counter += 1;
  return createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `g-${counter}`, title: `Give way ${counter}`, detail: "d", recommendation: change, priority, triageKept: true, ownerPlaybookId })!;
}

/** An approved plan queued to start behind a running session, for `hours`. */
function waitingPlan(options: { hours?: number; priority?: number; areas?: string[]; lends?: boolean; owned?: ReturnType<typeof task> } = {}) {
  const running = executingSession({ idle: false });
  patchSession(running.id, { areas: ["lib/scheduler"] });
  const owned = options.owned ?? task(options.priority ?? 50);
  const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Improvement: the waiting plan" });
  setSessionPlan(session.id, "Steps:\n1. Work");
  patchImprovementTask(owned.id, { status: "testing", dispatchSessionId: session.id });
  const hours = options.hours ?? 3;
  patchSession(session.id, {
    type: "improvement",
    dispatchedTaskIds: [owned.id],
    areas: options.areas ?? ["lib/scheduler", "lib/logging"],
    autoStart: true,
    waitingSince: new Date(Date.now() - hours * 60 * 60_000).toISOString()
  });
  // Behind a running session a plan first lends its areas to two batches (BACKFILLS_PER_WAITING_PLAN); used up here.
  if (!options.lends) for (let used = 0; used < BACKFILLS_PER_WAITING_PLAN; used += 1) incrementAutopilotCounter(`backfill:${session.id}`);
  return { session, task: owned, running };
}

const questions = () => listAttentionItems({ status: "open" }).filter((item) => item.decision?.action.type === "release_plan");
const pass = () => dispatchProject(PROJECT, { planRunner, startAgent });
const answer = (optionId: string, user: { id: string; role: "admin" | "standard" } = admin) => answerDecision({ itemId: questions()[0].id, user: user as typeof admin, optionId });

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setProjectMaxParallelSessions(PROJECT, 4);
  startAgent.mockClear();
  broken.on = false;
  broken.cleanup = false;
  resumeDispatch(PROJECT);
  setPolicy("balanced");
});

describe("asking whether a waiting plan should give way", () => {
  it("asks after the delay, names the urgent work and releases nothing by itself", async () => {
    const { session, task: owned } = waitingPlan({ hours: 3 });
    const urgent = task(95, "Change lib/logging/logger.ts");
    await pass();
    await pass();

    expect(questions()).toHaveLength(1);
    const [question] = questions();
    expect(question.decision!.ruleId).toBe("give_way");
    expect(question.decision!.options.map((option) => [option.id, option.label])).toEqual([["release", "Close Plan and Requeue"], ["keep", "Keep Waiting"]]);
    expect(question.detail).toContain("has waited 3 hours");
    expect(question.detail).toContain(urgent.id);
    expect(question.detail).toContain("No person approved this plan.");
    expect(getSessionById(session.id)).toMatchObject({ status: "approved", autoStart: true });
    expect(getSessionById(session.id)!.closedReason).toBeUndefined();
    expect(getImprovementTask(owned.id)).toMatchObject({ status: "testing", dispatchSessionId: session.id });
  });

  it("does not ask before the delay", async () => {
    waitingPlan({ hours: GIVE_WAY_AFTER_MS / 3_600_000 - 0.1 });
    task(95, "Change lib/logging/logger.ts");
    await pass();
    expect(questions()).toHaveLength(0);
  });

  it.each([50, 40])("never asks for work of priority %i against a plan of priority 50", async (priority) => {
    waitingPlan({ priority: 50 });
    task(priority, "Change lib/logging/logger.ts");
    await pass();
    expect(questions()).toHaveLength(0);
  });

  it("does not ask when the urgent work is on other areas", async () => {
    waitingPlan();
    task(95, "Change lib/auth.ts");
    await pass();
    expect(questions()).toHaveLength(0);
  });

  it("does not ask while the plan still lends its areas, so it holds nothing back", async () => {
    waitingPlan({ lends: true });
    task(95, "Change lib/logging/logger.ts");
    await pass();
    expect(questions()).toHaveLength(0);
  });

  it.each<[string, (urgentId: string) => void]>([
    ["is on hold", (id) => patchImprovementTask(id, { holdUntil: new Date(Date.now() + 60 * 60_000).toISOString() })],
    ["has used up its dispatch attempts", (id) => patchImprovementTask(id, { dispatchAttempts: loadPolicy(PROJECT).rules.escalation.maxFailures })],
    ["has failed too often", (id) => { for (let n = 0; n < loadPolicy(PROJECT).rules.escalation.maxFailures; n += 1) recordFailure("task", id); }],
    ["needs a person before it can start", (id) => patchImprovementTask(id, { askBeforeStart: { reason: "Ask first.", categories: [] } })]
  ])("neither asks nor releases when the urgent work %s", async (_label, block) => {
    const { session } = waitingPlan();
    block(task(95, "Change lib/logging/logger.ts").id);
    await pass();
    expect(questions()).toHaveLength(0);
    expect(await releaseWaitingPlan(PROJECT, session.id, "u-admin")).toBe(false);
    expect(getSessionById(session.id)).toMatchObject({ status: "approved", autoStart: true });
  });

  it.each<[string, (sessionId: string) => void]>([
    ["is starting, with its slot reserved", (id) => reserveSlot(id)],
    ["waits for a person", (id) => {
      createDecisionItem({
        projectId: PROJECT,
        title: "Approve a plan",
        detail: "d",
        recommendation: undefined,
        severity: "warning",
        decision: { question: "q", options: [], ruleId: "plan_approval", dedupeKey: `plan:${id}`, batchId: "b", action: { type: "approve_plan", sessionId: id } }
      });
    }]
  ])("refuses to release a plan that %s", async (_label, hold) => {
    const { session, task: owned } = waitingPlan();
    task(95, "Change lib/logging/logger.ts");
    hold(session.id);
    const before = getSessionById(session.id);
    try {
      expect(await releaseWaitingPlan(PROJECT, session.id, "u-admin")).toBe(false);
      expect(getSessionById(session.id)).toEqual(before);
      expect(getImprovementTask(owned.id)!.dispatchSessionId).toBe(session.id);
    } finally {
      releaseSlot(session.id);
    }
  });

  it("asks even when no planning slot is free", async () => {
    setProjectMaxParallelSessions(PROJECT, 1);
    waitingPlan();
    task(95, "Change lib/logging/logger.ts");
    expect(await pass()).toMatchObject({ code: "no_free_slot" });
    expect(questions()).toHaveLength(1);
  });

  it("says that a person approved the plan, and still only asks", async () => {
    const { session } = waitingPlan();
    const approval = createDecisionItem({
      projectId: PROJECT,
      title: "Approve a plan",
      detail: "d",
      recommendation: undefined,
      severity: "warning",
      decision: { question: "q", options: [], ruleId: "plan_approval", dedupeKey: `plan:${session.id}`, batchId: "b", action: { type: "approve_plan", sessionId: session.id } }
    });
    answerDecisionItem(approval.id, { optionId: "approve", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    task(95, "Change lib/logging/logger.ts");
    await pass();
    expect(questions()[0].detail).toContain("A person approved this plan.");
    expect(getSessionById(session.id)!.status).toBe("approved");
  });

  it("records when an approved session was first queued, keeps it and clears it on start", async () => {
    const { session, running } = waitingPlan({ hours: 0 });
    patchSession(session.id, { autoStart: false, waitingSince: undefined });
    expect(await startOrQueueSession(session.id, { startAgent })).toBe("waiting");
    const since = getSessionById(session.id)!.waitingSince!;
    expect(await startOrQueueSession(session.id, { startAgent })).toBe("waiting");
    expect(getSessionById(session.id)!.waitingSince).toBe(since);
    transitionSessionStatus(running.id, "completed");
    expect(await startOrQueueSession(session.id, { startAgent })).toBe("started");
    expect(getSessionById(session.id)!.waitingSince).toBeUndefined();
  });

  it("counts a session queued before the time was recorded from its creation", async () => {
    const { session } = waitingPlan();
    patchSession(session.id, { waitingSince: undefined });
    await startOrQueueSession(session.id, { startAgent });
    expect(getSessionById(session.id)!.waitingSince).toBe(getSessionById(session.id)!.createdAt);
  });
});

describe("when the check itself fails", () => {
  it("raises no question, releases nothing and lets the pass go on", async () => {
    const { session } = waitingPlan();
    task(95, "Change lib/logging/logger.ts");
    broken.on = true;
    // The pass reads the same input when it chooses batches, so it may fail there; the question step must not release.
    await pass().catch(() => undefined);
    expect(questions()).toHaveLength(0);
    expect(getSessionById(session.id)).toMatchObject({ status: "approved", autoStart: true });
  });
});

describe("answering", () => {
  async function asked() {
    const made = waitingPlan();
    const urgent = task(95, "Change lib/logging/logger.ts");
    await pass();
    return { ...made, urgent };
  }

  it("releases on yes, without the 24 hour hold, and the tasks queue behind the urgent work", async () => {
    const { session, task: owned, urgent } = await asked();
    const before = Date.now();
    const result = await answer("release");

    expect(result).toMatchObject({ ok: true, outcome: "The plan made way; it is closed and its tasks went back in the queue." });
    expect(getSessionById(session.id)).toMatchObject({ status: "failed", closedReason: "gave_way", autoStart: false });
    const released = getImprovementTask(owned.id)!;
    expect(released).toMatchObject({ status: "queued", holdReason: "gave_way", requeuedAfter: "gave_way" });
    expect(released.gaveWayAt).toBeDefined();
    expect(released.dispatchSessionId).toBeUndefined();
    expect(released.dispatchAttempts ?? 0).toBe(0);
    expect(Date.parse(released.holdUntil!) - before).toBeLessThanOrEqual(OWNER_REPLAN_HOLD_MS + 5_000);
    expect(OWNER_REPLAN_HOLD_MS).toBeLessThan(REJECTION_HOLD_MS);
    expect(listAutopilotAudit(PROJECT)).toEqual(expect.arrayContaining([expect.objectContaining({ actor: "u-admin", summary: `Closed ${session.id}: it made way for more urgent work` })]));

    // The hold over, the urgent work still waits (both planning slots are taken elsewhere): the released task stays behind.
    patchImprovementTask(owned.id, { holdUntil: undefined, proposedChange: "Change lib/logging/logger.ts" } as never);
    const other = executingSession({ idle: false });
    patchSession(other.id, { areas: ["lib/logging"] });
    await pass();
    expect(getImprovementTask(urgent.id)!.status).toBe("queued");
    const waiting = getWaitingBatches(PROJECT).find((batch) => batch.taskIds.includes(owned.id))!;
    expect(waiting.reason).toBe("Made way for more urgent work. It starts after that work no longer needs the same parts of the code.");
  });

  it("asks again before starting a released task whose start question was already used up", async () => {
    setPolicy("balanced", { taskDispatch: { application_update: { mode: "ask", minPriority: 0 } } });
    const starts = (taskId: string) =>
      listAttentionItems({ status: "open" }).filter((item) => item.decision?.action.type === "dispatch_tasks" && item.decision.action.taskIds.includes(taskId));
    const owned = task(50);
    await pass();
    const [first] = starts(owned.id);
    answerDecisionItem(first.id, { optionId: "approve", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    const { session } = waitingPlan({ owned });
    // Approved by its owner, so it starts by itself under a policy that asks.
    const urgent = task(95, "Change lib/logging/logger.ts", "pb-owner");
    await pass();
    await answer("release");
    expect(getSessionById(session.id)!.closedReason).toBe("gave_way");

    patchImprovementTask(urgent.id, { status: "rejected" });
    patchImprovementTask(owned.id, { holdUntil: undefined });
    await pass();
    expect(starts(owned.id)).toHaveLength(1);
    expect(starts(owned.id)[0].id).not.toBe(first.id);
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("keeps the plan on 'Keep Waiting' and does not ask again", async () => {
    const { session } = await asked();
    await answer("keep");
    await pass();
    expect(questions()).toHaveLength(0);
    expect(getSessionById(session.id)).toMatchObject({ status: "approved", autoStart: true });
  });

  it("changes nothing when the answer comes too late, and asks again if the block returns", async () => {
    const { session, task: owned, urgent } = await asked();
    patchImprovementTask(urgent.id, { priority: 10 });
    const result = await answer("release");
    expect(result).toMatchObject({ ok: true, outcome: RELEASE_UNCHANGED_OUTCOME });
    expect(getSessionById(session.id)).toMatchObject({ status: "approved" });
    expect(getImprovementTask(owned.id)!.dispatchSessionId).toBe(session.id);

    patchImprovementTask(urgent.id, { priority: 95 });
    await pass();
    expect(questions()).toHaveLength(1);
  });

  it("withdraws a question that no longer applies, and can ask again later", async () => {
    const { urgent } = await asked();
    patchImprovementTask(urgent.id, { priority: 10 });
    await pass();
    expect(questions()).toHaveLength(0);
    patchImprovementTask(urgent.id, { priority: 95 });
    await pass();
    expect(questions()).toHaveLength(1);
  });

  it("withdraws the question when the plan is rejected", async () => {
    const { session, task: owned } = await asked();
    expect(releaseRejectedSession(session.id, "u-admin")).toBe(true);
    expect(questions()).toHaveLength(0);
    // A rejected plan still gets the full hold.
    const released = getImprovementTask(owned.id)!;
    expect(released.holdReason).toBe("rejected_plan");
    expect(Date.parse(released.holdUntil!)).toBeGreaterThan(Date.now() + REJECTION_HOLD_MS - 60_000);
  });

  it("withdraws the question when the plan starts", async () => {
    const { session, running } = await asked();
    transitionSessionStatus(running.id, "completed");
    expect(await startOrQueueSession(session.id, { startAgent })).toBe("started");
    expect(questions()).toHaveLength(0);
  });

  it("releases nothing when the check before releasing fails", async () => {
    const { session, task: owned } = await asked();
    broken.on = true;
    expect(await answer("release")).toMatchObject({ ok: true, outcome: RELEASE_UNCHANGED_OUTCOME });
    expect(getSessionById(session.id)).toMatchObject({ status: "approved" });
    expect(getImprovementTask(owned.id)!.dispatchSessionId).toBe(session.id);
  });

  it("releases nothing when the waiting time cannot be read, or new work is paused", async () => {
    const { session } = await asked();
    patchSession(session.id, { waitingSince: "not a time" });
    expect(await releaseWaitingPlan(PROJECT, session.id, "u-admin")).toBe(false);
    patchSession(session.id, { waitingSince: new Date(0).toISOString() });
    pauseDispatch(PROJECT, "test");
    expect(await releaseWaitingPlan(PROJECT, session.id, "u-admin")).toBe(false);
    expect(getSessionById(session.id)!.status).toBe("approved");
  });

  it("releases a plan only once", async () => {
    const { session } = await asked();
    expect(await releaseWaitingPlan(PROJECT, session.id, "u-admin")).toBe(true);
    expect(await releaseWaitingPlan(PROJECT, session.id, "u-admin")).toBe(false);
  });

  it("has the tasks requeued even when a cleanup step of the release throws", async () => {
    const { session, task: owned } = await asked();
    broken.cleanup = true;
    await releaseWaitingPlan(PROJECT, session.id, "u-admin").catch(() => undefined);
    expect(getImprovementTask(owned.id)).toMatchObject({ status: "queued", requeuedAfter: "gave_way" });
    expect(getImprovementTask(owned.id)!.dispatchSessionId).toBeUndefined();
  });

  it("never counts a closed plan as a failure, even with a task still on it", async () => {
    const { session, task: owned } = await asked();
    await answer("release");
    patchImprovementTask(owned.id, { status: "testing", dispatchSessionId: session.id, holdUntil: undefined });
    onSessionFailed(session.id);
    expect(getImprovementTask(owned.id)).toMatchObject({ status: "queued", dispatchAttempts: 0 });
    expect(failureCount("task", owned.id)).toBe(0);
  });

  it("says when the urgent work also waits for other work", async () => {
    waitingPlan({ areas: ["lib/scheduler", "lib/logging"] });
    task(95, "Change lib/scheduler.ts and lib/logging/logger.ts");
    await pass();
    expect(questions()[0].detail).toContain("also waits for other work in progress");
  });

  it("refuses a user without access to the project", async () => {
    const { session } = await asked();
    const outsider = inviteUser("outsider@example.test", "standard");
    const result = await answer("release", { id: outsider.id, role: "standard" });
    expect(result).toEqual({ ok: false, error: "forbidden" });
    expect(getSessionById(session.id)).toMatchObject({ status: "approved" });
    expect(questions()).toHaveLength(1);
  });

  it("never restarts or re-marks a released session", async () => {
    const { session } = await asked();
    await answer("release");
    for (const status of ["executing", "completed", "failed", "approved", "refining"] as const) {
      expect(transitionSessionStatus(session.id, status)).toBeUndefined();
    }
    expect(setSessionPlan(session.id, "A new plan")).toBeUndefined();
    expect(getSessionById(session.id)!.status).toBe("failed");
    expect(await startOrQueueSession(session.id, { startAgent })).toBe("failed");
    expect(startAgent).not.toHaveBeenCalled();
    expect(await startAgentInBackground({ sessionId: session.id })).toEqual({ ok: false, reason: "The app closed this plan before it started, so no agent is started for it." });
  });
});

describe("deleting a project", () => {
  it("removes the counters of released plans, and leaves other projects'", async () => {
    const project = createProject({ name: "Gone", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" });
    const session = createSession({ projectId: project.id, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "p" });
    const owned = createImprovementTaskFromPlaybook({ projectId: project.id, runId: "gone", title: "t", detail: "d", recommendation: "r", triageKept: true })!;
    const keys = [`release-asked:${session.id}`, `requeued:${owned.id}`];
    for (const key of [...keys, "release-asked:s-elsewhere", "requeued:it-elsewhere"]) incrementAutopilotCounter(key);
    expect(keys.map(getAutopilotCounter)).toEqual([1, 1]);
    expect((await deleteProjectWithOptions({ projectId: project.id, actorUserId: "u-admin", projectNameConfirmation: "Gone", deleteRepositories: false })).ok).toBe(true);
    expect(keys.map(getAutopilotCounter)).toEqual([0, 0]);
    expect(getAutopilotCounter("release-asked:s-elsewhere")).toBe(1);
    expect(getAutopilotCounter("requeued:it-elsewhere")).toBe(1);
  });
});
