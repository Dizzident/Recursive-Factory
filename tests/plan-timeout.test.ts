import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

// Every plan here comes from a fake runner; this keeps any other call away from a real `claude`.
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

import { dispatchProject, holdTasksForBudget, launchBatch, waitForPlanningForTests } from "@/lib/autonomy/dispatcher";
import { answerDecision } from "@/lib/autonomy/decisions";
import { failureCount } from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { setBackgroundJobCapsProvider, waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { pauseDispatch } from "@/lib/dispatch/pause";
import { noteUsageLimit } from "@/lib/dispatch/usage-limit";
import { REASON_TEXT } from "@/lib/dispatch/cadence";
import { writeDispatcherStatus } from "@/lib/dispatch/status";
import { buildDispatcherSummary } from "@/lib/dispatch/summary";
import {
  createImprovementTaskFromPlaybook,
  createSession,
  getImprovementTask,
  getSessionById,
  installOwnerTemplatesForProject,
  listAttentionItems,
  listAutopilotAudit,
  patchImprovementTask,
  recordClaudeUsage,
  setProjectMaxParallelSessions,
  writeMetadataValue
} from "@/lib/mock-db";
import type { ClaudeOneShotFailureCode, ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import { queuePlanJob } from "@/lib/plan-job";
import { PROJECT, clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";

const TIMEOUT_TEXT = "Planning timed out for queued work.";

function task(title: string) {
  const created = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${title}`, title, detail: `Reflection for ${title}`, recommendation: title });
  if (!created) throw new Error("duplicate task");
  return created;
}

function failingPlanner(code: ClaudeOneShotFailureCode, reason = "Claude did not respond within 180 seconds.") {
  return vi.fn(async () => ({ ok: false as const, code, reason }));
}

const timeout = { ok: false as const, code: "timeout" as const, reason: "Claude did not respond within 600 seconds." };
const planned = {
  ok: true as const,
  text: JSON.stringify({ summary: "Do it", steps: ["Do the work"], newRepositories: [], filesToModify: 1, changedPaths: ["lib/project-user-runtime.ts"], testSuites: 1, assumptions: [] })
};

/** Answers each call with the next reply, and the last reply from then on. */
function replies(...results: ClaudeOneShotResult[]) {
  let call = 0;
  return vi.fn(async (_input: ClaudeOneShotInput) => results[Math.min(call++, results.length - 1)]);
}

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs-1", alreadyRunning: false }));

/** One pass whose plan fails, then the pass that finds the task held. */
async function failThenLook(code: ClaudeOneShotFailureCode, reason?: string) {
  const queued = task("Tidy lib/a.ts");
  const planRunner = failingPlanner(code, reason);
  const failed = await dispatchProject(PROJECT, { planRunner, startAgent });
  const waiting = await dispatchProject(PROJECT, { planRunner, startAgent });
  return { id: queued.id, planRunner, failed, waiting, held: getImprovementTask(queued.id)! };
}

function writeStatus() {
  const now = new Date().toISOString();
  writeDispatcherStatus(PROJECT, { lastCheckAt: now, nextCheckAt: now, intervalMs: 1000, code: "failures", queueDepth: 1 });
}

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
});

describe("a plan that times out", () => {
  it("runs the planner twice, holds the batch, counts one attempt and marks the hold", async () => {
    const { planRunner, failed, held } = await failThenLook("timeout");

    expect(failed).toMatchObject({ status: "failed", code: "failures" });
    expect(planRunner).toHaveBeenCalledTimes(2);
    expect(held).toMatchObject({ status: "queued", dispatchAttempts: 1, holdReason: "failure" });
    expect(failureCount("task", held.id)).toBe(1);
    expect(held.holdUntil).toBeDefined();
    expect(held.planTimeoutHoldUntil).toBe(held.holdUntil);
  });

  it("is planned again after each hold, until the failure limit asks a person", async () => {
    const queued = task("Tidy lib/a.ts");
    const planRunner = failingPlanner("timeout");
    const max = loadPolicy(PROJECT).rules.escalation.maxFailures;
    expect(max).toBeGreaterThan(1);

    for (let attempt = 1; attempt <= max; attempt += 1) {
      await dispatchProject(PROJECT, { planRunner, startAgent });
      expect(planRunner).toHaveBeenCalledTimes(attempt * 2);
      patchImprovementTask(queued.id, { holdUntil: new Date(Date.now() - 1000).toISOString() });
    }

    expect(await dispatchProject(PROJECT, { planRunner, startAgent })).toMatchObject({ status: "asked" });
    expect(planRunner).toHaveBeenCalledTimes(max * 2);
    expect(getImprovementTask(queued.id)).toMatchObject({ dispatchState: "blocked", dispatchAttempts: max });
  });

  it("says so in the dispatcher's reason and on the project page", async () => {
    const { waiting, held } = await failThenLook("timeout");

    expect(waiting).toEqual({ status: "waiting", reason: "the queued tasks are on hold: planning timed out", code: "failures", until: held.holdUntil });
    expect(buildDispatcherSummary(PROJECT).reason).toBe(TIMEOUT_TEXT);
    writeStatus();
    expect(buildDispatcherSummary(PROJECT).reason).toBe(`${REASON_TEXT.failures} ${TIMEOUT_TEXT}`);
  });

  it("says when only some held tasks timed out", async () => {
    const { planRunner } = await failThenLook("timeout");
    const other = task("Tidy lib/b.ts");
    patchImprovementTask(other.id, { holdUntil: new Date(Date.now() + 60 * 60_000).toISOString(), holdReason: "failure" });

    expect(await dispatchProject(PROJECT, { planRunner, startAgent })).toMatchObject({ reason: "the queued tasks are on hold: planning timed out for some of them" });
    expect(buildDispatcherSummary(PROJECT).reason).toBe(TIMEOUT_TEXT);
  });

  it("drops the text when a later hold replaces this one", async () => {
    const { id, planRunner } = await failThenLook("timeout");
    holdTasksForBudget(PROJECT, [id], new Date(Date.now() + 1000));
    writeStatus();

    expect(await dispatchProject(PROJECT, { planRunner, startAgent })).toMatchObject({ reason: "the queued tasks are on hold", code: "spend_limit" });
    expect(buildDispatcherSummary(PROJECT).reason).toBe(REASON_TEXT.failures);
  });

  it("drops the text once the hold has expired", async () => {
    const { id } = await failThenLook("timeout");
    const past = new Date(Date.now() - 1000).toISOString();
    patchImprovementTask(id, { holdUntil: past, planTimeoutHoldUntil: past });
    writeStatus();

    expect(buildDispatcherSummary(PROJECT).reason).toBe(REASON_TEXT.failures);
  });
});

describe("a plan that fails for another reason", () => {
  // The message alone must not count: only the runner's code does.
  it("is held the same way, with no timeout text", async () => {
    const { failed, waiting, held } = await failThenLook("process_error", "Claude did not respond within 180 seconds.");
    writeStatus();

    expect(failed).toMatchObject({ status: "failed", code: "failures" });
    expect(held).toMatchObject({ status: "queued", dispatchAttempts: 1, holdReason: "failure" });
    expect(held.planTimeoutHoldUntil).toBeUndefined();
    expect(waiting).toEqual({ status: "waiting", reason: "the queued tasks are on hold", code: "failures", until: held.holdUntil });
    expect(buildDispatcherSummary(PROJECT).reason).toBe(REASON_TEXT.failures);
  });
});

describe("the one retry of a timed-out first plan", () => {
  afterEach(async () => {
    setBackgroundJobCapsProvider(undefined);
    await waitForBackgroundJobsForTests();
  });

  it("creates the session with no hold when the retry succeeds", async () => {
    const queued = task("Tidy lib/a.ts");
    const planRunner = replies(timeout, planned);
    await dispatchProject(PROJECT, { planRunner, startAgent });

    expect(planRunner).toHaveBeenCalledTimes(2);
    const after = getImprovementTask(queued.id)!;
    expect(after.status).toBe("testing");
    expect(after.holdUntil).toBeUndefined();
    expect(after.dispatchAttempts ?? 0).toBe(0);
    expect(getSessionById(after.dispatchSessionId!)).toBeDefined();
  });

  it("holds without the timeout text when the retry fails another way", async () => {
    const queued = task("Tidy lib/a.ts");
    const planRunner = replies(timeout, { ok: false, code: "process_error", reason: "Claude CLI failed to run." });
    await dispatchProject(PROJECT, { planRunner, startAgent });

    expect(planRunner).toHaveBeenCalledTimes(2);
    expect(getImprovementTask(queued.id)).toMatchObject({ dispatchAttempts: 1, holdReason: "failure" });
    expect(getImprovementTask(queued.id)!.planTimeoutHoldUntil).toBeUndefined();
  });

  it("does not retry a failure that is not a timeout", async () => {
    const { planRunner } = await failThenLook("process_error");
    expect(planRunner).toHaveBeenCalledTimes(1);
  });

  // Each condition arises during the first run, after the dispatcher's earlier checks have passed.
  it.each([
    { name: "the budget is used up", arise: () => void recordClaudeUsage({ projectId: PROJECT, source: "plan", costUsd: 100_000 }) },
    { name: "the subscription is at its usage limit", arise: () => void noteUsageLimit("Claude usage limit reached") },
    { name: "new work is paused", arise: () => void pauseDispatch(PROJECT, "Cleaning up") },
    { name: "the stored pause cannot be read", arise: () => writeMetadataValue(`dispatch_paused:${PROJECT}`, "garbled") },
    { name: "the stored limit cannot be read", arise: () => writeMetadataValue("dispatch_usage_limit_until", "garbled") }
  ])("is not made when $name, and the batch is held as after one timeout", async ({ arise }) => {
    const queued = task("Tidy lib/a.ts");
    const planRunner = vi.fn(async () => {
      arise();
      return timeout;
    });
    await dispatchProject(PROJECT, { planRunner, startAgent });

    expect(planRunner).toHaveBeenCalledTimes(1);
    const held = getImprovementTask(queued.id)!;
    expect(held).toMatchObject({ status: "queued", dispatchAttempts: 1, holdReason: "failure" });
    expect(held.planTimeoutHoldUntil).toBe(held.holdUntil);
    expect(failureCount("task", queued.id)).toBe(1);
  });

  it("is made over budget when a person allowed the spend for every task", async () => {
    const queued = task("Tidy lib/a.ts");
    patchImprovementTask(queued.id, { spendApprovedAt: new Date().toISOString() });
    const planRunner = vi.fn(async () => {
      recordClaudeUsage({ projectId: PROJECT, source: "plan", costUsd: 100_000 });
      return timeout;
    });
    await dispatchProject(PROJECT, { planRunner, startAgent });

    expect(planRunner).toHaveBeenCalledTimes(2);
  });

  it("is not made over budget when the spend was allowed for only one task of the batch", async () => {
    const allowed = task("Tidy lib/aaa/one.ts");
    const other = task("Tidy lib/aaa/one.ts again");
    patchImprovementTask(allowed.id, { spendApprovedAt: new Date().toISOString() });
    const planRunner = vi.fn(async () => {
      recordClaudeUsage({ projectId: PROJECT, source: "plan", costUsd: 100_000 });
      return timeout;
    });
    await dispatchProject(PROJECT, { planRunner, startAgent });

    expect(planRunner).toHaveBeenCalledTimes(1);
    // Both were in the one batch that was planned, and both are held.
    for (const id of [allowed.id, other.id]) {
      expect(getImprovementTask(id)).toMatchObject({ status: "queued", dispatchAttempts: 1, holdReason: "failure" });
    }
  });

  // A new project's session estimate is $2. Both batches are still being planned when the budget check runs.
  it.each([
    { name: "one estimate but not two", room: 3, calls: 2 },
    { name: "both", room: 5, calls: 4 }
  ])("counts every batch being planned: room for $name", async ({ room, calls }) => {
    setPolicy("balanced", { spend: { dailyUsd: 100, monthlyUsd: 1000 } });
    setProjectMaxParallelSessions(PROJECT, 2);
    setBackgroundJobCapsProvider(() => ({ general: 1, plan: 2 }));
    task("Tidy lib/aaa/one.ts");
    task("Tidy lib/bbb/two.ts");
    let started = 0;
    let bothStarted: () => void;
    const both = new Promise<void>((resolve) => (bothStarted = resolve));
    const planRunner = vi.fn(async () => {
      started += 1;
      if (started === 2) {
        recordClaudeUsage({ projectId: PROJECT, source: "plan", costUsd: 100 - room });
        bothStarted();
      }
      await both;
      return timeout;
    });
    await dispatchProject(PROJECT, { planRunner, startAgent }, { outsideLock: true });
    await waitForPlanningForTests();

    expect(planRunner).toHaveBeenCalledTimes(calls);
  });

  it("is not made for a revision", async () => {
    installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
    setPolicy("balanced");
    const oneShot = async (input: ClaudeOneShotInput): Promise<ClaudeOneShotResult> => {
      const consult = (input.jsonSchema as { required?: string[] }).required?.includes("answer");
      return { ok: true, text: JSON.stringify(consult ? { answer: "Keep it small.", sources: [], confidence: "high" } : { decision: "request_changes", summary: "No.", reasons: ["Keep per-project users"] }) };
    };
    const planRunner = replies(planned, timeout);
    await launchBatch(PROJECT, [task("Change the sandbox in lib/project-user-runtime.ts")], { planRunner, startAgent, owner: { oneShot } });

    // The first plan and one revision, which timed out and was not run again.
    expect(planRunner).toHaveBeenCalledTimes(2);
  });

  it("is not made for a manual plan", async () => {
    const runner = vi.mocked(runClaudeOneShot);
    runner.mockClear();
    runner.mockImplementation(async (input) => (input.usageSource === "plan" ? timeout : { ok: false, code: "claude_error", reason: "no consult" }));
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Tidy lib/a.ts" });
    queuePlanJob({ sessionId: session.id, requesterId: "u-admin", refinement: "", requestId: "req-1" });
    await waitForBackgroundJobsForTests();
    await vi.waitFor(() => expect(getSessionById(session.id)!.planJob?.state).toBe("failed"));

    expect(runner.mock.calls.filter(([input]) => input.usageSource === "plan")).toHaveLength(1);
  });
});

const stopped = (stopReason: "budget" | "turns", reason: string) => ({ ok: false as const, code: "claude_error" as const, stopReason, costUsd: 5.03, reason: `Claude did not finish successfully: ${reason}` });

describe.each([
  ["spending cap", "spending cap of $5", stopped("budget", "the run hit its spend limit (error_max_budget_usd)")],
  ["turn limit", "limit of 50 turns", stopped("turns", "the run hit its turn limit (error_max_turns)")]
])("a plan that reaches its %s", (_name, limit, capped) => {
  const questions = (id: string) => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.decision?.action.type === "dispatch_tasks" && item.detail.includes(id));
  const uncounted = (id: string) => {
    expect(getImprovementTask(id)!.dispatchAttempts ?? 0).toBe(0);
    expect(getImprovementTask(id)!.holdUntil).toBeUndefined();
    expect(failureCount("task", id)).toBe(0);
  };

  it("asks a person at once about a single task, with what the plan cost, and pays for no other plan before the answer", async () => {
    const { id } = task("Tidy lib/a.ts");
    patchImprovementTask(id, { spendApprovedAt: new Date().toISOString() });
    const planRunner = replies(capped);
    expect(await dispatchProject(PROJECT, { planRunner, startAgent })).toMatchObject({ status: "asked", code: "decision_pending" });
    await dispatchProject(PROJECT, { planRunner, startAgent });
    expect(planRunner).toHaveBeenCalledTimes(1);
    expect(questions(id)).toHaveLength(1);
    expect(questions(id)[0].detail).toContain("It cost $5.03.");
    expect(questions(id)[0].detail).toContain(limit);
    expect(getImprovementTask(id)).toMatchObject({ status: "queued", dispatchState: "blocked" });
    // "Allow it" on a budget question was for the plan that is spent.
    expect(getImprovementTask(id)!.spendApprovedAt).toBeUndefined();
    uncounted(id);
  });

  it("plans a single task once more for each answer, and asks a new question when that plan stops too", async () => {
    const { id } = task("Tidy lib/a.ts");
    const runner = vi.mocked(runClaudeOneShot);
    runner.mockClear();
    runner.mockImplementation(async () => capped);
    await dispatchProject(PROJECT, { startAgent });
    const [first] = questions(id);
    expect(await answerDecision({ itemId: first.id, user: { id: "u-admin", role: "admin" }, optionId: "approve" })).toMatchObject({ ok: true });
    await waitForPlanningForTests();
    expect(runner.mock.calls.filter(([input]) => input.usageSource === "plan")).toHaveLength(2);
    expect(questions(id)).toHaveLength(1);
    expect(questions(id)[0].id).not.toBe(first.id);
    uncounted(id);
    await answerDecision({ itemId: questions(id)[0].id, user: { id: "u-admin", role: "admin" }, optionId: "reject" });
    expect(getImprovementTask(id)!.dispatchState).toBe("declined");
  });

  it("sends several tasks back to be planned one by one, with no hold and no counted failure", async () => {
    const tasks = [task("Tidy lib/a.ts"), task("Also tidy lib/a.ts")];
    for (const { id } of tasks) patchImprovementTask(id, { spendApprovedAt: new Date().toISOString() });
    const planRunner = replies(capped, planned);
    expect(await dispatchProject(PROJECT, { planRunner, startAgent })).toMatchObject({ status: "waiting", code: "held" });
    for (const { id } of tasks) {
      expect(planRunner.mock.calls[0][0].prompt).toContain(getImprovementTask(id)!.proposedChange);
      expect(getImprovementTask(id)).toMatchObject({ status: "queued", planAlone: true, requeuedAfter: "plan_cap" });
      expect(getImprovementTask(id)!.spendApprovedAt).toBeUndefined();
      expect(questions(id)).toHaveLength(0);
      uncounted(id);
    }
    expect(listAutopilotAudit(PROJECT)).toContainEqual(expect.objectContaining({ summary: expect.stringContaining(`reached its ${limit}`), outcome: expect.stringContaining("It cost $5.03") }));

    await dispatchProject(PROJECT, { planRunner, startAgent });
    // One plan a task: the next one covers a single one of them.
    expect(planRunner).toHaveBeenCalledTimes(2);
    expect(tasks.map(({ id }) => getImprovementTask(id)!.status).sort()).toEqual(["queued", "testing"]);
  });

  it("asks nothing about a task that was declined while its plan was written", async () => {
    const { id } = task("Tidy lib/a.ts");
    await dispatchProject(PROJECT, { planRunner: vi.fn(async () => (patchImprovementTask(id, { dispatchState: "declined" }), capped)), startAgent });
    expect(getImprovementTask(id)!.dispatchState).toBe("declined");
    expect(questions(id)).toHaveLength(0);
  });

  it("plans the tasks one by one when a revision reached it and the owners send the plan back", async () => {
    installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
    setPolicy("balanced");
    const oneShot = async (input: ClaudeOneShotInput): Promise<ClaudeOneShotResult> => {
      const consult = (input.jsonSchema as { required?: string[] }).required?.includes("answer");
      return { ok: true, text: JSON.stringify(consult ? { answer: "Keep it small.", sources: [], confidence: "high" } : { decision: "request_changes", summary: "No.", reasons: ["Keep per-project users"] }) };
    };
    const tasks = [task("Change the sandbox in lib/project-user-runtime.ts"), task("Also change the sandbox in lib/project-user-runtime.ts")];
    const planRunner = replies(planned, capped);
    await launchBatch(PROJECT, tasks, { planRunner, startAgent, owner: { oneShot } });
    expect(planRunner).toHaveBeenCalledTimes(2);
    for (const { id } of tasks) expect(getImprovementTask(id)).toMatchObject({ status: "queued", planAlone: true, ownerReplans: 1 });
  });

  it("marks a manual plan, so only a person proposes it again", async () => {
    vi.mocked(runClaudeOneShot).mockImplementation(async (input) => (input.usageSource === "plan" ? capped : { ok: false, code: "claude_error", reason: "no consult" }));
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Tidy lib/a.ts" });
    queuePlanJob({ sessionId: session.id, requesterId: "u-admin", refinement: "", requestId: "req-1" });
    await waitForBackgroundJobsForTests();
    await vi.waitFor(() => expect(getSessionById(session.id)!.planJob).toMatchObject({ state: "failed", stoppedAtCap: true, error: expect.stringContaining("It cost $5.03.") }));
  });
});
