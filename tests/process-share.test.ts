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
import { CI_ROOT_NOTE } from "@/lib/ci-watch/root-note";
import { CI_WATCH_SOURCE, createDocumentationTask, createImprovementTaskFromPlaybook, createSession, getImprovementTask, patchImprovementTask, patchSession, setProjectMaxParallelSessions } from "@/lib/mock-db";
import { holdNewTasks, releaseNewTasks } from "@/lib/dispatch/pause";
import type { ImprovementTask } from "@/lib/types";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, setPolicy } from "./autonomy-helpers";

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
    ["Change lib/autonomy/hard-stops.ts and its test tests/hard-stops.test.ts"],
    ["Shorten SPEC.md and AGENTS.md"],
    ["Correct what docs/architecture/flows.md says about decisions.ts"]
  ])("counts %s", (text) => {
    expect(of(text)).toBe(true);
  });

  it.each([["Fix lib/scheduler.ts and tick IMPLEMENTATION_PLAN.md"], ["Make the page faster"], ["Fix tests/scheduler.test.ts"], ["Fix app/page.tsx; read AGENTS.md first"], ["Fix the memory limit in docker-compose.yml and describe it in docs/AGENT_HOST.md"], ["Fix next.config.mjs and note it in AGENTS.md"], ["Add a stage to the Dockerfile. Note it in AGENTS.md."], ["Raise a version in package.json, see docs/architecture/flows.md"], ["Fix .github/workflows/ci.yml as docs/deploy.md says"], ["Ignore it in .gitignore (AGENTS.md)"]])("does not count %s", (text) => {
    expect(of(text)).toBe(false);
  });

  it("never counts a fix of the CI watch, whatever it names", () => {
    expect(of("Change AGENTS.md", { sourceSessionId: CI_WATCH_SOURCE })).toBe(false);
    // A task whose maker names no source is not taken for one of the CI watch.
    const unnamed = task("Change AGENTS.md", { runId: undefined });
    expect(unnamed.sourceSessionId).toBe("app");
    expect(isProcessTask(unnamed)).toBe(true);
    expect(of("Change AGENTS.md", { labels: ["ci-watch"] })).toBe(false);
  });

  it("never counts a finding of the Security owner, but counts its document updates and a policy proposal", () => {
    expect(of("Close the gap in lib/autonomy/policy.ts", { labels: ["security"] })).toBe(false);
    expect(of("Update docs/security/policy.md", { labels: ["security"], type: "documentation_update" })).toBe(true);
    expect(of("Security decides", { labels: ["team-manager", "security", "policy-proposal"] })).toBe(true);
  });

  it("does not take the files of the CI note for the task's own", () => {
    expect(of(`Fix tests/scheduler.test.ts\n${CI_ROOT_NOTE}`)).toBe(false);
    expect(of(`Fix tests/scheduler.test.ts\n${CI_ROOT_NOTE}\nChange AGENTS.md`)).toBe(true);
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

  /** Ordinary work that is queued and cannot start now, each for one reason. */
  const NOT_READY: Array<[string, () => unknown]> = [
    ["is on hold", () => patchImprovementTask(task("Change lib/aaa/one.ts").id, { holdUntil: new Date(Date.now() + 3_600_000).toISOString(), holdReason: "failure" })],
    ["waits for an earlier slice", () => task("Change lib/aaa/one.ts", { design: { fromTaskId: "it-none", path: "docs/design/x.md", slice: 2 } as never })],
    [
      "changes the same code as work in progress",
      () => {
        patchSession(executingSession({ idle: false }).id, { areas: ["lib/aaa"] });
        return task("Change lib/aaa/one.ts");
      }
    ],
    ["waits for an approval", () => task("Change lib/aaa/one.ts", { askBeforeStart: { reason: "It names a risk.", categories: [] } })],
    ["failed too often", () => patchImprovementTask(task("Change lib/aaa/one.ts").id, { dispatchAttempts: 99 })]
  ];

  it("starts ordinary work first and leaves process work over the share queued, saying why", async () => {
    const own = processTask({ priority: 90 });
    const other = task("Change lib/scheduler.ts");
    await dispatchProject(PROJECT, deps);
    expect(isStarted(other)).toBe(true);
    expect(getImprovementTask(own.id)).toMatchObject({ status: "queued" });
    expect(isStarted(own)).toBe(false);
    expect(getWaitingBatches(PROJECT)).toEqual([expect.objectContaining({ taskIds: [own.id], reason: expect.stringContaining("at most 25%") })]);
    // Nothing else is left to start: the project does not stand idle.
    await dispatchProject(PROJECT, deps);
    expect(isStarted(own)).toBe(true);
  });

  it.each(NOT_READY)("starts process work when the only other task %s", async (_name, queueOther) => {
    queueOther();
    const own = processTask();
    await dispatchProject(PROJECT, deps);
    expect(isStarted(own)).toBe(true);
  });

  it.each(NOT_READY)("keeps the share while one task is ready and another %s", async (_name, queueOther) => {
    queueOther();
    const own = processTask({ priority: 90 });
    const other = task("Change lib/bbb/two.ts");
    await dispatchProject(PROJECT, deps);
    expect([isStarted(own), isStarted(other)]).toEqual([false, true]);
  });

  it("keeps the share for process work that is more urgent and changes the same code as the ready task", async () => {
    const own = task("Change lib/integration.ts", { priority: 90, planAlone: true });
    const other = task("Change lib/integration.ts and lib/bbb/two.ts");
    await dispatchProject(PROJECT, deps);
    expect([isStarted(own), isStarted(other)]).toEqual([false, true]);
  });

  it.each([
    ["a CI fix", { sourceSessionId: CI_WATCH_SOURCE, runId: undefined, labels: ["ci-watch"] }, `CI failed.\n${CI_ROOT_NOTE}\nFAIL tests/scheduler.test.ts`],
    ["a Security finding in gate code", { labels: ["security"] }, "Close the gap in lib/autonomy/policy.ts"]
  ])("starts %s beside ready work, although the share is used up", async (_name, extra, text) => {
    for (let index = 0; index < 4; index += 1) dispatched(processTask());
    const fix = task(text, { priority: 95, planAlone: true, ...extra });
    const [own, other] = [processTask({ priority: 90 }), task("Change lib/bbb/two.ts")];
    await dispatchProject(PROJECT, deps);
    expect([fix, own, other].map(isStarted)).toEqual([true, false, true]);
  });

  it("starts process work alone under the usual limits only", async () => {
    setProjectMaxParallelSessions(PROJECT, 1);
    const [first, second] = [processTask({ planAlone: true }), processTask({ planAlone: true })];
    await dispatchProject(PROJECT, deps);
    expect([isStarted(first), isStarted(second)]).toEqual([true, false]);
  });

  it("counts process work that started alone in the 24 hours", async () => {
    const alone = processTask();
    await dispatchProject(PROJECT, deps);
    expect(isStarted(alone)).toBe(true);
    ordinary(3);
    // Without the first one this would be one of four, which is within the share.
    const own = processTask();
    const other = task("Change lib/bbb/two.ts");
    await dispatchProject(PROJECT, deps);
    expect([isStarted(own), isStarted(other)]).toEqual([false, true]);
  });

  it("starts the most urgent process task once there is room for one", async () => {
    ordinary(3);
    const later = processTask({ priority: 40 });
    const first = processTask({ priority: 90 });
    task("Change lib/bbb/two.ts");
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
      const other = task("Change lib/bbb/two.ts");
      expect(await dispatchProject(PROJECT, deps, { outsideLock: true })).toMatchObject({ code: "dispatched" });
      finish();
      await waitForPlanningForTests();
      expect([isStarted(next), isStarted(other)]).toEqual([false, true]);
    } finally {
      finish();
    }
  });

  it("limits an owner's documentation tasks as well, whatever approved them", async () => {
    const doc = createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: "pb", runId: "r", title: "Update docs", proposedChange: "c", docChange: { reason: "r", files: [] } as never })!;
    task("Change lib/bbb/two.ts");
    await dispatchProject(PROJECT, deps);
    expect(isStarted(doc)).toBe(false);
  });

  it("starts what a person approved, over the share, by the answer itself and in a pass after a hold", async () => {
    setPolicy("guided");
    const own = processTask();
    const held = processTask();
    expect(admitProcessTasks(PROJECT, [own], [])).toEqual([]);
    const answer = (entry: ImprovementTask) => ({ texts: textsOf([entry]), by: "person" as const, policy: policyVersion(PROJECT) });
    expect(await dispatchApprovedTasks([own.id], deps, answer(own))).toMatchObject({ status: expect.stringMatching(/asked|dispatched/) });
    expect(isStarted(own)).toBe(true);
    const other = task("Change lib/bbb/two.ts");
    holdNewTasks(PROJECT, "rework");
    for (const entry of [held, other]) await dispatchApprovedTasks([entry.id], deps, answer(entry));
    releaseNewTasks(PROJECT);
    await dispatchProject(PROJECT, deps);
    expect([isStarted(held), isStarted(other)]).toEqual([true, true]);
  });

  it("limits nothing at 100", async () => {
    vi.stubEnv("RF_PROCESS_TASK_PERCENT", "100");
    const own = processTask();
    task("Change lib/bbb/two.ts");
    await dispatchProject(PROJECT, deps);
    expect(isStarted(own)).toBe(true);
  });
});
