import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { MAX_INTERVAL_MS, MIN_INTERVAL_MS, nextCheck } from "@/lib/dispatch/cadence";
import type { ReasonCode } from "@/lib/dispatch/cadence";
import { createDispatchController, DEBOUNCE_MS } from "@/lib/dispatch/controller";
import type { ControllerDeps, DispatchController } from "@/lib/dispatch/controller";
import type { PassOutcome } from "@/lib/dispatch/pass";
import { readDispatcherStatus, writeDispatcherStatus } from "@/lib/dispatch/status";
import { classifyUsageLimit, DEFAULT_USAGE_WAIT_MS } from "@/lib/dispatch/usage-limit";
import {
  createImprovementTaskFromPlaybook,
  createSession,
  getInterventionPolicy,
  getSystemSettings,
  patchImprovementTask,
  recordSessionReflection,
  saveInterventionPolicy,
  setProjectMaxParallelSessions,
  setSessionPlan,
  transitionSessionStatus,
  updateSystemSettings
} from "@/lib/mock-db";
import { PROJECT } from "./autonomy-helpers";

const OTHER = "p-other";
const MINUTE = 60_000;
let controller: DispatchController | undefined;

function outcome(code: ReasonCode, extra: Partial<PassOutcome> = {}): PassOutcome {
  return { code, queueDepth: 0, result: { status: "idle", reason: code }, startedSessionIds: [], ...extra };
}

function start(deps: ControllerDeps = {}, codes: () => ReasonCode = () => "nothing_queued") {
  const runPass = vi.fn(async (_projectId: string, _options: { force?: boolean }) => outcome(codes()));
  controller = createDispatchController({ runPass, listProjects: () => [PROJECT], enabled: () => true, ...deps });
  return { controller, runPass };
}

/** Boots the controller and lets the boot pass happen, so a test only counts what comes after it. */
async function booted(codes?: () => ReasonCode) {
  const made = start({}, codes);
  made.controller.start();
  await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
  made.runPass.mockClear();
  return made;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-21T10:00:00Z") });
});

afterEach(() => {
  controller?.stop();
  controller = undefined;
  vi.useRealTimers();
});

function executing() {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "x" });
  setSessionPlan(session.id, "Steps:\n1. x");
  transitionSessionStatus(session.id, "executing");
  return session.id;
}

const task = (title: string) => createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: title, title, detail: "d", recommendation: "r" })!;

describe("dispatch on events", () => {
  const events: Array<[string, () => () => unknown]> = [
    ["a session is accepted", () => {
      const id = executing();
      return () => transitionSessionStatus(id, "completed");
    }],
    ["a session fails", () => {
      const id = executing();
      return () => transitionSessionStatus(id, "failed");
    }],
    ["a playbook or owner queues a task", () => () => task("new work")],
    ["a reflection queues tasks", () => {
      const id = executing();
      return () => recordSessionReflection(id, "r", [{ type: "application_update", description: "a", proposedChange: "a" }, { type: "application_update", description: "b", proposedChange: "b" }]);
    }],
    ["a task goes back to the queue", () => {
      const queued = task("returns");
      patchImprovementTask(queued.id, { status: "testing" });
      return () => patchImprovementTask(queued.id, { status: "queued" });
    }],
    ["the autonomy settings change", () => () => saveInterventionPolicy({ ...getInterventionPolicy(PROJECT)!, preset: "autonomous" })],
    ["the project's parallel limit changes", () => () => setProjectMaxParallelSessions(PROJECT, 5)],
    ["the global cap changes", () => () => updateSystemSettings({ ...getSystemSettings(), globalMaxParallelSessions: 7 })],
    ["a decision is answered", () => {
      const { item } = requestDecision({ projectId: PROJECT, dedupeKey: "k", title: "t", question: "q", context: "c", options: [{ id: "approve", label: "a", description: "d" }], ruleId: "deploy", action: { type: "record_only", topic: "deploy" } });
      return () => answerDecision({ itemId: item.id, user: { id: "u-admin", role: "admin" }, optionId: "approve" });
    }]
  ];

  it.each(events)("runs exactly one debounced pass when %s", async (_name, prepare) => {
    const fire = prepare();
    const { runPass } = await booted();

    await fire();
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
    expect(runPass).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(runPass).toHaveBeenCalledTimes(1);
    expect(runPass).toHaveBeenCalledWith(PROJECT, { force: false });
  });

  it("looks at every project once at boot", async () => {
    const { controller, runPass } = start({ listProjects: () => [PROJECT, OTHER] });
    controller.start(30_000);
    await vi.advanceTimersByTimeAsync(30_000 + DEBOUNCE_MS);
    expect(runPass.mock.calls.map(([id]) => id)).toEqual([PROJECT, OTHER]);
  });

  it("runs a pass when the budget window rolls over", async () => {
    vi.setSystemTime(new Date("2026-12-21T23:59:00Z"));
    const { runPass } = await booted(() => "spend_limit");
    // Before midnight only the fallback checks have run; push them out of the way.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runPass).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(31_000 + DEBOUNCE_MS);
    expect(runPass).toHaveBeenCalledTimes(1);
  });

  it("never runs two passes of a project at once, and runs once more for what arrived meanwhile", async () => {
    let running = 0;
    let most = 0;
    let release: Array<() => void> = [];
    const runPass = vi.fn(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => release.push(resolve));
      running -= 1;
      return outcome("nothing_queued");
    });
    const { controller } = start({ runPass });
    controller.handle({ projectId: PROJECT, kind: "tasks_queued" });
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    for (let index = 0; index < 3; index += 1) {
      controller.handle({ projectId: PROJECT, kind: "tasks_queued" });
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    }
    controller.runNow(PROJECT);
    expect(runPass).toHaveBeenCalledTimes(1);

    release.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(runPass).toHaveBeenCalledTimes(2);
    // The person's request is the stronger reason: the one extra pass is forced.
    expect(runPass).toHaveBeenLastCalledWith(PROJECT, { force: true });
    release.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(runPass).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
  });

  it("leaves automatic passes alone while the scheduler is off, but runs a requested one", async () => {
    const { controller, runPass } = start({ enabled: () => false });
    controller.handle({ projectId: PROJECT, kind: "tasks_queued" });
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(runPass).not.toHaveBeenCalled();
    controller.runNow(PROJECT);
    await vi.advanceTimersByTimeAsync(0);
    expect(runPass).toHaveBeenCalledTimes(1);
  });

  it("does nothing until it is started", async () => {
    const { runPass } = start();
    task("unheard");
    await vi.advanceTimersByTimeAsync(MAX_INTERVAL_MS);
    expect(runPass).not.toHaveBeenCalled();
  });
});

describe("the adaptive fallback check", () => {
  it.each(["nothing_queued", "area_conflict", "spend_limit", "failures", "usage_limit", "decision_pending", "no_free_slot"] as ReasonCode[])("doubles up to an hour while %s", (code) => {
    const now = new Date();
    const intervals: number[] = [];
    let previous: number | undefined;
    for (let index = 0; index < 7; index += 1) {
      previous = nextCheck({ code, previousIntervalMs: previous, reset: false, now }).intervalMs;
      intervals.push(previous / MINUTE);
    }
    expect(intervals).toEqual([3, 6, 12, 24, 48, 60, 60]);
  });

  it("stays short while there is work and room, starts over on an event and wakes for a known time", () => {
    const now = new Date();
    expect(nextCheck({ code: "ready", previousIntervalMs: 48 * MINUTE, reset: false, now }).intervalMs).toBe(MIN_INTERVAL_MS);
    expect(nextCheck({ code: "nothing_queued", previousIntervalMs: 48 * MINUTE, reset: true, now }).intervalMs).toBe(MIN_INTERVAL_MS);
    const wakeAt = new Date(now.getTime() + 2 * MINUTE);
    expect(nextCheck({ code: "held", previousIntervalMs: 48 * MINUTE, reset: false, now, wakeAt }).nextCheckAt).toEqual(wakeAt);
  });

  it("backs off on the timer, shortens when work appears, and records the next check with its reason", async () => {
    let code: ReasonCode = "nothing_queued";
    const { runPass } = await booted(() => code);
    expect(readDispatcherStatus(PROJECT)).toMatchObject({ code: "nothing_queued", intervalMs: 3 * MINUTE });

    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(runPass).toHaveBeenCalledTimes(1);
    expect(readDispatcherStatus(PROJECT)?.intervalMs).toBe(6 * MINUTE);
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(readDispatcherStatus(PROJECT)?.intervalMs).toBe(12 * MINUTE);

    code = "dispatched";
    await vi.advanceTimersByTimeAsync(12 * MINUTE);
    expect(readDispatcherStatus(PROJECT)).toMatchObject({ code: "dispatched", intervalMs: 3 * MINUTE, nextCheckAt: new Date(Date.now() + 3 * MINUTE).toISOString() });
  });

  it("restores the stored interval after a restart, without checking before the boot delay", async () => {
    writeDispatcherStatus(PROJECT, { lastCheckAt: new Date().toISOString(), nextCheckAt: new Date(Date.now() - MINUTE).toISOString(), intervalMs: 24 * MINUTE, code: "nothing_queued", queueDepth: 0 });
    const { controller, runPass } = start();
    controller.start(10 * MINUTE);
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(runPass).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runPass).toHaveBeenCalledTimes(1);
    expect(readDispatcherStatus(PROJECT)?.intervalMs).toBe(48 * MINUTE);
  });

  it("keeps checking with backoff when a pass throws", async () => {
    const runPass = vi.fn(async (): Promise<PassOutcome> => {
      throw new Error("boom");
    });
    const { controller } = start({ runPass });
    controller.runNow(PROJECT);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(runPass).toHaveBeenCalledTimes(2);
    expect(readDispatcherStatus(PROJECT)).toMatchObject({ code: "failures", intervalMs: 6 * MINUTE });
  });
});

describe("Claude usage limits", () => {
  const now = new Date("2026-12-21T10:00:00Z");

  it("reads the reset time when one is given", () => {
    const epoch = Math.floor(Date.parse("2026-12-21T12:00:00Z") / 1000);
    expect(classifyUsageLimit(`Claude AI usage limit reached|${epoch}`, now)?.until.toISOString()).toBe("2026-12-21T12:00:00.000Z");
    expect(classifyUsageLimit("You've hit your limit. It resets at 3pm (UTC).", now)?.until.toISOString()).toBe("2026-12-21T15:00:00.000Z");
  });

  it("waits a default time without one, and ignores other errors", () => {
    expect(classifyUsageLimit("rate_limit_error: too many requests", now)?.until.getTime()).toBe(now.getTime() + DEFAULT_USAGE_WAIT_MS);
    expect(classifyUsageLimit("Claude is not signed in", now)).toBeUndefined();
    expect(classifyUsageLimit("The plan exceeds the file limit", now)).toBeUndefined();
  });
});
