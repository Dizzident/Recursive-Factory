/** At most a quarter of the tasks started in 24 hours are about the factory's own process. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

import { policyVersion, textsOf } from "@/lib/autonomy/start-approval";
import { dispatchApprovedTasks, dispatchProject, getWaitingBatches, waitForPlanningForTests } from "@/lib/autonomy/dispatcher";
import { admitProcessTasks, DEFAULT_PROCESS_SHARE_PERCENT, isProcessTask, PROCESS_SHARE_WINDOW_MS, processSharePercent } from "@/lib/autonomy/process-share";
import { createDocumentationTask, createImprovementTaskFromPlaybook, createSession, getImprovementTask, listAttentionItems, patchSession, setProjectMaxParallelSessions } from "@/lib/mock-db";
import { holdNewTasks, releaseNewTasks } from "@/lib/dispatch/pause";
import type { ImprovementTask } from "@/lib/types";
import { PROJECT, clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";

const plan = vi.fn(async () => ({ ok: true, text: JSON.stringify({ summary: "s", steps: ["Do it"], newRepositories: [], filesToModify: 1, changedPaths: ["lib/a.ts"], testSuites: 1, assumptions: [] }) }) as never);
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs", alreadyRunning: false }));
const deps = { planRunner: plan, startAgent };
let made = 0;
const task = (recommendation: string, extra: Partial<Parameters<typeof createImprovementTaskFromPlaybook>[0]> = {}) =>
  createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `p-${(made += 1)}`, title: `Task number ${made}`, detail: "d", recommendation, triageKept: true, ...extra })!;
const processTask = (extra: Partial<Parameters<typeof createImprovementTaskFromPlaybook>[0]> = {}) => task("Change AGENTS.md", extra);

/** A session that was started for a task, `hoursAgo`. */
function dispatched(entry: ImprovementTask, hoursAgo = 1) {
  vi.setSystemTime(Date.now() - hoursAgo * 3_600_000);
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "x" });
  vi.setSystemTime(Date.now() + hoursAgo * 3_600_000);
  patchSession(session.id, { dispatchedTaskIds: [entry.id] });
}
const ordinary = (count: number, hoursAgo?: number) => Array.from({ length: count }, () => dispatched(task("Change lib/a.ts"), hoursAgo));
const isStarted = (entry: ImprovementTask) => Boolean(getImprovementTask(entry.id)!.dispatchSessionId);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clearBusyProject();
  setPolicy("balanced");
  setProjectMaxParallelSessions(PROJECT, 8);
  plan.mockClear();
});

afterEach(async () => {
  await waitForPlanningForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("what counts as a process task", () => {
  const of = (text: string, extra: Partial<ImprovementTask> = {}) => isProcessTask({ type: "application_update", description: "Improve it", proposedChange: text, ...extra });

  it.each([
    ["Add a rule to AGENTS.md"],
    ["Correct docs/architecture/flows.md and docs/security/change-log.md"],
    ["Change lib/autonomy/hard-stops.ts and its test tests/hard-stops.test.ts"]
  ])("counts %s", (text) => {
    expect(of(text)).toBe(true);
  });

  it.each([["Fix lib/scheduler.ts and tick IMPLEMENTATION_PLAN.md"], ["Make the page faster"], ["Fix tests/scheduler.test.ts"], ["Fix app/page.tsx; read AGENTS.md first"]])("does not count %s", (text) => {
    expect(of(text)).toBe(false);
  });

  it("goes by type and label too, and never counts an urgent fix", () => {
    expect(of("Anything", { type: "documentation_update" })).toBe(true);
    expect(of("Fix lib/scheduler.ts", { labels: ["team-manager"] })).toBe(true);
    expect(of("Change AGENTS.md", { labels: ["urgent"] })).toBe(false);
  });
});

describe("the setting", () => {
  it.each([
    [undefined, DEFAULT_PROCESS_SHARE_PERCENT],
    ["", 25],
    ["40", 40],
    ["0", 0],
    ["100", 100],
    ["101", 25],
    ["-5", 25],
    ["1e2", 25],
    ["all", 25]
  ])("reads %s as %s", (value, percent) => {
    expect(processSharePercent({ RF_PROCESS_TASK_PERCENT: value } as unknown as NodeJS.ProcessEnv)).toBe(percent);
  });
});

describe("the share", () => {
  beforeEach(() => clearQueuedTasks());

  it.each([
    [0, 0, 0],
    [2, 0, 0],
    [3, 0, 1],
    [6, 0, 2],
    [3, 1, 0],
    [6, 1, 1]
  ])("after %i ordinary and %i process tasks, %i more may start", (others, own, admitted) => {
    ordinary(others);
    for (let index = 0; index < own; index += 1) dispatched(processTask());
    const wanted = [processTask(), processTask(), processTask()];
    expect(admitProcessTasks(PROJECT, wanted, [])).toEqual(wanted.slice(0, admitted));
  });

  it("forgets work older than 24 hours", () => {
    ordinary(3, PROCESS_SHARE_WINDOW_MS / 3_600_000 + 1);
    expect(admitProcessTasks(PROJECT, [processTask()], [])).toEqual([]);
  });

  it("counts process work still being planned, and other work only once it has a session", () => {
    ordinary(3);
    expect(admitProcessTasks(PROJECT, [processTask()], [processTask()])).toEqual([]);
    expect(admitProcessTasks(PROJECT, [processTask(), processTask()], Array.from({ length: 9 }, () => task("Change lib/a.ts")))).toHaveLength(1);
  });

  it("counts a task started twice once", () => {
    const repeated = task("Change lib/a.ts");
    for (let index = 0; index < 5; index += 1) dispatched(repeated);
    expect(admitProcessTasks(PROJECT, [processTask()], [])).toEqual([]);
  });
});

describe("a pass", () => {
  beforeEach(() => clearQueuedTasks());

  it("starts ordinary work and leaves process work over the share queued, saying why", async () => {
    const own = processTask({ priority: 90 });
    const other = task("Change lib/scheduler.ts");
    await dispatchProject(PROJECT, deps);
    expect(isStarted(other)).toBe(true);
    expect(getImprovementTask(own.id)).toMatchObject({ status: "queued" });
    expect(isStarted(own)).toBe(false);
    expect(getWaitingBatches(PROJECT)).toEqual([expect.objectContaining({ taskIds: [own.id], reason: expect.stringContaining("at most 25%") })]);
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "waiting", code: "process_share" });
  });

  it("starts the most urgent process task once there is room for one", async () => {
    ordinary(3);
    const later = processTask({ priority: 40 });
    const first = processTask({ priority: 90 });
    await dispatchProject(PROJECT, deps);
    expect([isStarted(first), isStarted(later)]).toEqual([true, false]);
  });

  it("counts a process task whose plan is still being written", async () => {
    ordinary(3);
    processTask({ priority: 90 });
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const slow = vi.fn(async () => {
      await gate;
      return (plan as () => Promise<never>)();
    });
    try {
      expect(await dispatchProject(PROJECT, { planRunner: slow, startAgent }, { outsideLock: true })).toMatchObject({ code: "dispatched" });
      const next = processTask();
      expect(await dispatchProject(PROJECT, deps)).toMatchObject({ code: "process_share" });
      expect(isStarted(next)).toBe(false);
    } finally {
      finish();
    }
  });

  it("limits an owner's documentation tasks as well, whatever approved them", async () => {
    const doc = createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: "pb", runId: "r", title: "Update docs", proposedChange: "c", docChange: { reason: "r", files: [] } as never })!;
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ code: "process_share" });
    expect(isStarted(doc)).toBe(false);
  });

  it("asks no question about process work it could not start, and starts what a person approved", async () => {
    setPolicy("guided");
    const own = processTask();
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ code: "process_share" });
    const questions = () => listAttentionItems({ status: "open" }).filter((item) => item.decision?.action.type === "dispatch_tasks");
    expect(questions()).toEqual([]);
    ordinary(3);
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "asked" });
    // Other process work used up the room meanwhile: the person's answer still starts it.
    dispatched(processTask());
    expect(admitProcessTasks(PROJECT, [own], [])).toEqual([]);
    const answer = { texts: textsOf([own]), by: "person" as const, policy: policyVersion(PROJECT) };
    expect(await dispatchApprovedTasks([own.id], deps, answer)).toMatchObject({ status: expect.stringMatching(/asked|dispatched/) });
    expect(isStarted(own)).toBe(true);
  });

  it("lets a pass start what a person approved while it was held, over the share", async () => {
    setPolicy("guided");
    const own = processTask();
    holdNewTasks(PROJECT, "rework");
    await dispatchApprovedTasks([own.id], deps, { texts: textsOf([own]), by: "person", policy: policyVersion(PROJECT) });
    releaseNewTasks(PROJECT);
    await dispatchProject(PROJECT, deps);
    expect(isStarted(own)).toBe(true);
  });

  it("limits nothing at 100", async () => {
    vi.stubEnv("RF_PROCESS_TASK_PERCENT", "100");
    const own = processTask();
    await dispatchProject(PROJECT, deps);
    expect(isStarted(own)).toBe(true);
  });
});
