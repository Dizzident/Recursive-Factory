/** The text of a failed plan can be Claude's or the CLI's own: it stays in the delivery run and reaches no log or audit entry. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as unknown[]);
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  return {
    ...actual,
    getLogger: (scope: string) => Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (...args: unknown[]) => void logged.push([scope, level, ...args])]))
  };
});

vi.mock("@/lib/claude/one-shot", async (original) => ({
  ...(await original<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

/** Set by a test: the planner answers with this. Git is a stand-in here, so no commit's files are read. */
const planned = vi.hoisted(() => ({ result: undefined as unknown }));
vi.mock("@/lib/claude/session-plan", async (original) => {
  const actual = await original<typeof import("@/lib/claude/session-plan")>();
  return { ...actual, generateSessionPlan: (...input: Parameters<typeof actual.generateSessionPlan>) => (planned.result ? Promise.resolve(planned.result) : actual.generateSessionPlan(...input)) };
});

import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { dispatchProject, startOrQueueSession, waitForPlanningForTests } from "@/lib/autonomy/dispatcher";
import { failureCount } from "@/lib/autonomy/guards";
import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { usageLimitedUntil } from "@/lib/dispatch/usage-limit";
import { createImprovementTaskFromPlaybook, createPlaybookRun, createSession, getAttentionItem, getImprovementTask, getPlaybookRun, getSessionById, listAttentionItems, listAutopilotAudit, patchImprovementTask, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { queuePlanJob } from "@/lib/plan-job";
import { executePlaybookRun } from "@/lib/playbooks/runner";
import { detectStuck } from "@/lib/team-manager/detect";
import { listRuns } from "@/lib/workflows/store";
import { listThread } from "@/lib/workflows/thread";
import { clearBusyProject, clearQueuedTasks, PROJECT, setPolicy } from "./autonomy-helpers";
import { makePlaybook } from "./playbooks-helpers";

const SECRET = `sk-ant-api03-${"a1B2".repeat(12)}`;
const SENTENCE = "The purple elephant asked for the deploy key.";
const PLANTED = `API error. ${SENTENCE} ${SECRET}`;

const reply = (reason: string, code = "claude_error") => vi.fn(async () => ({ ok: false, code, reason }) as never);
const startAgent = vi.fn(async () => ({ ok: true }) as never);
const task = () => createImprovementTaskFromPlaybook({ projectId: PROJECT, sourceSessionId: "s-origin", title: "Tidy lib/a.ts", detail: "d", recommendation: "Change lib/a.ts" })!;
const failures = () => listAutopilotAudit(PROJECT).filter((entry) => entry.summary.startsWith("Could not plan work"));
const text = (value: unknown) => JSON.stringify(value);
const expectClean = (value: unknown) => {
  expect(text(value)).not.toContain("purple elephant");
  expect(text(value)).not.toContain(SECRET);
};
const dispatchLogs = () => logged.filter((entry) => (entry as unknown[])[2] === "dispatch failed").map((entry) => (entry as unknown[])[3]);

const starts = () => logged.filter((entry) => (entry as unknown[])[2] === "could not start an approved session").map((entry) => ((entry as unknown[])[3] as { failure: string }).failure);

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("autonomous");
  logged.length = 0;
  planned.result = undefined;
});

describe("a failed plan's own text", () => {
  it.each([
    ["in a pass that waits for the plan", false],
    ["in a pass that plans in the background", true]
  ])("reaches no log and no audit entry %s", async (_name, outsideLock) => {
    const queued = task();
    const result = await dispatchProject(PROJECT, { planRunner: reply(PLANTED), startAgent }, { outsideLock });
    await waitForPlanningForTests();
    expect(getImprovementTask(queued.id)!.dispatchAttempts).toBe(1);
    expectClean(result);
    expectClean(logged);
    expect(dispatchLogs()).toEqual([{ projectId: PROJECT, taskIds: [queued.id], code: "failures", failure: "planner_failed" }]);
    const [entry] = failures();
    expectClean(entry);
    expect(entry).toMatchObject({ outcome: expect.stringMatching(/^The planner did not deliver a usable plan\./), refs: { taskIds: queued.id, failure: "planner_failed" } });
    // The run keeps it, redacted, for whoever looks into the failure.
    const thread = text(listThread(listRuns(PROJECT).find((run) => run.templateKey === "change-delivery")!.id));
    expect(thread).toContain("purple elephant");
    expect(thread).not.toContain(SECRET);
  });

  it("reaches no audit entry through a person's answer that started the plan", async () => {
    const queued = task();
    vi.mocked(runClaudeOneShot).mockResolvedValueOnce({ ok: false, code: "claude_error", reason: PLANTED } as never);
    const { item: { id } } = requestDecision({ projectId: PROJECT, dedupeKey: "start", title: "Start?", question: "?", context: "", options: [{ id: "approve", label: "Start", description: "" }, { id: "reject", label: "No", description: "" }], ruleId: "task_dispatch", action: { type: "dispatch_tasks", taskIds: [queued.id] } });
    expect(await answerDecision({ itemId: id, user: { id: "u-admin" }, optionId: "approve" })).toMatchObject({ outcome: expect.stringContaining("Could not start: The planner did not deliver a usable plan.") });
    expectClean(getAttentionItem(id));
    expectClean(listAutopilotAudit(PROJECT));
    expectClean(logged);
  });

  it.each([
    ["timeout", "timeout"],
    ["auth_unavailable", "auth_unavailable"]
  ])("is named by its code %s", async (code, failure) => {
    task();
    await dispatchProject(PROJECT, { planRunner: reply(PLANTED, code), startAgent });
    expect(failures()[0].refs).toMatchObject({ failure });
    expect(dispatchLogs()).toEqual([expect.objectContaining({ failure })]);
    expectClean([logged, failures()]);
  });

  it("is still read for a usage limit before it is dropped", async () => {
    const queued = task();
    await dispatchProject(PROJECT, { planRunner: reply(`Claude AI usage limit reached. ${PLANTED}`), startAgent });
    expect(usageLimitedUntil()).toBeInstanceOf(Date);
    expect(failureCount("task", queued.id)).toBe(0);
    expect(failures()[0].refs).toMatchObject({ failure: "usage_limit" });
    expectClean([logged, failures()]);
  });

  it("names the real cause in the question after repeated failures: instruction files that could not be checked", async () => {
    const asked = async (result: unknown) => {
      clearQueuedTasks();
      const queued = task();
      planned.result = result;
      // One more pass than the limit asks the question.
      for (let round = 0; round < 6 && getImprovementTask(queued.id)!.dispatchState !== "blocked"; round += 1) {
        patchImprovementTask(queued.id, { holdUntil: undefined });
        await dispatchProject(PROJECT, { planRunner: reply(PLANTED), startAgent });
      }
      return listAttentionItems({ projectIds: [PROJECT] }).find((item) => item.title.startsWith("Work keeps failing") && item.detail.includes(queued.id))!.detail;
    };
    const unverified = { ok: false, reason: `The instruction files could not be read at commit abc. ${PLANTED}`, authUnavailable: false, instructionsUnverified: true };
    const context = await asked(unverified);
    expect(context).toContain("The project's instruction files (CLAUDE.md, AGENTS.md) could not be read and checked in its git repository");
    expect(context).toContain("fails the same way until that repository is repaired");
    expect(context).not.toContain("signed in");
    expect(failures()[0].refs).toMatchObject({ failure: "instructions_unverified" });
    expectClean([context, logged, failures()]);
    expect(await asked(undefined)).toContain("Trying again may need Claude to be signed in or the plan to be simpler.");
  });

  it("does not reach the log when an approved session cannot start", async () => {
    const refusing = (result: Record<string, unknown> = {}) => vi.fn(async () => ({ ok: false, reason: PLANTED, ...result }) as never);
    const plan = async () => ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Make the change"], newRepositories: [], filesToModify: 1, testSuites: 1, assumptions: [] }) }) as never;
    task();
    await dispatchProject(PROJECT, { planRunner: plan, startAgent: refusing() });
    expect(starts()).toEqual(["not_started"]);
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ outcome: expect.stringContaining("the agent could not be started yet") });
    expectClean([logged, listAutopilotAudit(PROJECT)]);
    const start = async (result: Record<string, unknown>) => {
      logged.length = 0;
      clearBusyProject();
      const { id } = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Tidy" });
      setSessionPlan(id, "Steps:\n1. Tidy");
      transitionSessionStatus(id, "approved");
      expect(await startOrQueueSession(id, { startAgent: refusing(result) })).toBe("failed");
      expectClean(logged);
      return starts();
    };
    expect(await start({ authUnavailable: true })).toEqual(["auth_unavailable"]);
    expect(await start({ modelRefused: true })).toEqual(["model_refused"]);
    expect(await start({ hostUnreachable: true })).toEqual(["host_unreachable"]);
    expect(await start({ hostOutdated: true })).toEqual(["host_outdated"]);
    expect(await start({ reason: `Claude AI usage limit reached. ${PLANTED}` })).toEqual(["usage_limit"]);
  });

  it("does not reach the log of a plan that a person asked for, whose page shows it", async () => {
    const plan = async (result: Record<string, unknown>) => {
      logged.length = 0;
      planned.result = { ok: false, reason: PLANTED, authUnavailable: false, ...result };
      const { id } = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Tidy" });
      queuePlanJob({ sessionId: id, requesterId: "u-admin", refinement: "", requestId: "r" });
      await waitForBackgroundJobsForTests();
      expect(text(getSessionById(id)!.planJob)).toContain("purple elephant");
      expectClean([logged, listAutopilotAudit(PROJECT)]);
      return logged.filter((entry) => (entry as unknown[])[2] === "plan job failed").map((entry) => ((entry as unknown[])[3] as { failure: string }).failure);
    };
    expect(await plan({})).toEqual(["planner_failed"]);
    expect(await plan({ instructionsUnverified: true })).toEqual(["instructions_unverified"]);
    expect(await plan({ reason: `Claude AI usage limit reached. ${PLANTED}` })).toEqual(["usage_limit"]);
  });

  it("does not reach the log of a playbook run, whose record keeps it", async () => {
    const run = createPlaybookRun({ playbookId: makePlaybook({ promptTemplate: "x" }).id, trigger: "manual" })!;
    await executePlaybookRun(run.id, { oneShot: reply(PLANTED) });
    expect(getPlaybookRun(run.id)!.error).toContain("purple elephant");
    expectClean([logged, listAutopilotAudit(PROJECT)]);
    expect(logged).toContainEqual(["playbooks.runner", "warn", "playbook run ended without a report", expect.objectContaining({ status: "failed", failure: "claude_error" })]);
  });

  it("still tells the Team Manager whether a plan failed the same way twice", async () => {
    const twice = async (reasons: string[]) => {
      clearQueuedTasks();
      const queued = task();
      for (const reason of reasons) {
        patchImprovementTask(queued.id, { holdUntil: undefined });
        await dispatchProject(PROJECT, { planRunner: reply(reason), startAgent });
      }
      return detectStuck(PROJECT, {}).findings.filter((finding) => finding.kind === "plan_failing_twice" && finding.targetId === queued.id);
    };
    const [same] = await twice([PLANTED, PLANTED]);
    expect(same.cause).toContain("The last two plans failed with: The planner did not deliver a usable plan.");
    expectClean(same);
    expect(await twice([PLANTED, "Another error."])).toEqual([]);
  });
});
