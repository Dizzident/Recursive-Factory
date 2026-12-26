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

import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { dispatchProject, waitForPlanningForTests } from "@/lib/autonomy/dispatcher";
import { failureCount } from "@/lib/autonomy/guards";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { usageLimitedUntil } from "@/lib/dispatch/usage-limit";
import { createImprovementTaskFromPlaybook, getAttentionItem, getImprovementTask, listAutopilotAudit, patchImprovementTask } from "@/lib/mock-db";
import { detectStuck } from "@/lib/team-manager/detect";
import { listRuns } from "@/lib/workflows/store";
import { listThread } from "@/lib/workflows/thread";
import { clearBusyProject, clearQueuedTasks, PROJECT, setPolicy } from "./autonomy-helpers";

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

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("autonomous");
  logged.length = 0;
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
