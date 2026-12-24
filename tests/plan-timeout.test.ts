import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

// Every plan here comes from a fake runner; this keeps any other call away from a real `claude`.
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

import { dispatchProject, holdTasksForBudget } from "@/lib/autonomy/dispatcher";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { REASON_TEXT } from "@/lib/dispatch/cadence";
import { writeDispatcherStatus } from "@/lib/dispatch/status";
import { buildDispatcherSummary } from "@/lib/dispatch/summary";
import { createImprovementTaskFromPlaybook, getImprovementTask, patchImprovementTask } from "@/lib/mock-db";
import type { ClaudeOneShotFailureCode } from "@/lib/claude/one-shot";
import { PROJECT, clearBusyProject, clearQueuedTasks } from "./autonomy-helpers";

const TIMEOUT_TEXT = "Planning timed out for queued work.";

function task(title: string) {
  const created = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${title}`, title, detail: `Reflection for ${title}`, recommendation: title });
  if (!created) throw new Error("duplicate task");
  return created;
}

function failingPlanner(code: ClaudeOneShotFailureCode, reason = "Claude did not respond within 180 seconds.") {
  return vi.fn(async () => ({ ok: false as const, code, reason }));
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
  it("runs the planner once, holds the batch, counts one attempt and marks the hold", async () => {
    const { planRunner, failed, held } = await failThenLook("timeout");

    expect(failed).toMatchObject({ status: "failed", code: "failures" });
    expect(planRunner).toHaveBeenCalledTimes(1);
    expect(held).toMatchObject({ status: "queued", dispatchAttempts: 1, holdReason: "failure" });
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
      expect(planRunner).toHaveBeenCalledTimes(attempt);
      patchImprovementTask(queued.id, { holdUntil: new Date(Date.now() - 1000).toISOString() });
    }

    expect(await dispatchProject(PROJECT, { planRunner, startAgent })).toMatchObject({ status: "asked" });
    expect(planRunner).toHaveBeenCalledTimes(max);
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
