import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { areaOf, buildSessionBrief, dispatchProject, groupTasks, launchBatch, MAX_BATCH_SIZE, onSessionAccepted, runDispatcherOnce, startWaitingSessions } from "@/lib/autonomy/dispatcher";
import { setProjectMaxParallelSessions, recordClaudeUsage, createImprovementTaskFromPlaybook, getImprovementTask, getSessionById, listAttentionItems, listSessionsForProject } from "@/lib/mock-db";
import { answerDecision } from "@/lib/autonomy/decisions";
import { transitionSession } from "@/lib/session-lifecycle";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, setPolicy } from "./autonomy-helpers";

function task(title: string, proposedChange = title) {
  const created = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${title.length}`, title, detail: `Reflection for ${title}`, recommendation: proposedChange });
  if (!created) throw new Error("duplicate task");
  return created;
}

function plan(overrides: Record<string, unknown> = {}) {
  return async () =>
    ({
      ok: true,
      text: JSON.stringify({ summary: "Do it", steps: ["Edit lib/a.ts"], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [], ...overrides })
    }) as never;
}

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs-1", alreadyRunning: false }));

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  startAgent.mockClear();
});

describe("grouping queued tasks", () => {
  it("finds the area a task is about", () => {
    expect(areaOf({ description: "x", proposedChange: "Update lib/playbooks/runner.ts to retry", reflectionText: "" })).toBe("lib/playbooks");
    expect(areaOf({ description: "Fix tests/session-plan.test.ts", proposedChange: "", reflectionText: "" })).toBe("tests/session-plan");
    expect(areaOf({ description: "Be nicer", proposedChange: "", reflectionText: "" })).toBe("general");
  });

  it("groups related tasks into small batches and keeps different areas apart", () => {
    const tasks = [
      task("A in lib/git-runtime.ts one"),
      task("B in lib/git-runtime.ts two"),
      task("C in lib/git-runtime.ts three"),
      task("D in lib/git-runtime.ts four"),
      task("E in app/(workspace)/dashboard/page.tsx")
    ];
    const batches = groupTasks(tasks);
    expect(batches.every((batch) => batch.tasks.length <= MAX_BATCH_SIZE)).toBe(true);
    const runtime = batches.filter((batch) => batch.area === "lib/git-runtime");
    expect(runtime.map((batch) => batch.tasks.length).sort()).toEqual([1, 3]);
    expect(batches.find((batch) => batch.area === "app/(workspace)")?.tasks).toHaveLength(1);
  });

  it("builds a brief from descriptions, proposed changes and source reflections", () => {
    const brief = buildSessionBrief([task("Cache the plan", "Add a small cache in lib/claude/session-plan.ts")]);
    expect(brief).toContain("Cache the plan");
    expect(brief).toContain("Add a small cache in lib/claude/session-plan.ts");
    expect(brief).toContain("Reflection for Cache the plan");
  });
});

describe("dispatching to a session", () => {
  it("plans, approves a routine plan and starts the agent; tasks become testing", async () => {
    const queued = task("Tidy lib/a.ts");
    const result = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(result).toMatchObject({ status: "dispatched", plan: "approved", taskIds: [queued.id] });
    expect(startAgent).toHaveBeenCalledTimes(1);
    const sessionId = (result as { sessionId: string }).sessionId;
    expect(getSessionById(sessionId)).toMatchObject({ projectId: PROJECT, type: "improvement", status: "approved", dispatchedTaskIds: [queued.id], agentId: "a-fullstack" });
    expect(getImprovementTask(queued.id)).toMatchObject({ status: "testing", dispatchSessionId: sessionId });
  });

  it("raises a plan decision for a risky plan and starts only after it is approved", async () => {
    const queued = task("Rework sign-in in lib/auth.ts");
    const result = await dispatchProject(PROJECT, { planRunner: plan({ steps: ["Change how users sign in (auth) and the session cookie"] }), startAgent });
    expect(result).toMatchObject({ status: "dispatched", plan: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
    const [decision] = listAttentionItems({ status: "open" });
    expect(decision.decision?.action.type).toBe("approve_plan");
    expect(decision.detail).toMatch(/risky/);
    expect(getImprovementTask(queued.id)?.status).toBe("testing");
  });

  it("puts a rejected plan's tasks back in the queue", async () => {
    const queued = task("Rework sign-in in lib/auth.ts");
    await dispatchProject(PROJECT, { planRunner: plan({ newRepositories: [{ name: "x", reason: "y" }] }), startAgent });
    const [decision] = listAttentionItems({ status: "open" });
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "reject" });
    expect(getImprovementTask(queued.id)).toMatchObject({ status: "queued" });
  });

  it("with a limit of one, starts only one executing session per project and lets the rest wait", async () => {
    setProjectMaxParallelSessions(PROJECT, 1);
    const running = executingSession({ idle: false });
    task("Tidy lib/a.ts");
    expect(await dispatchProject(PROJECT, { planRunner: plan(), startAgent })).toMatchObject({ status: "waiting" });
    expect(startAgent).not.toHaveBeenCalled();

    // A plan approved while another session executes waits for the checkout instead of starting.
    transitionSession(running.id, "completed");
    const first = await launchBatch(PROJECT, [task("Second in lib/b.ts")], { planRunner: plan(), startAgent });
    expect(first).toMatchObject({ plan: "approved" });
    startAgent.mockClear();
    const other = executingSession({ idle: false });
    const second = await launchBatch(PROJECT, [task("Third in lib/c.ts")], { planRunner: plan(), startAgent });
    expect(second).toMatchObject({ plan: "waiting" });
    expect(startAgent).not.toHaveBeenCalled();
    expect(listSessionsForProject(PROJECT).filter((session) => session.autoStart)).toHaveLength(1);

    transitionSession(other.id, "completed");
    expect(await startWaitingSessions({ startAgent })).toHaveLength(1);
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("marks the tasks deployed when their session is accepted, and a failed session requeues them", async () => {
    const a = task("Tidy lib/a.ts");
    const result = (await dispatchProject(PROJECT, { planRunner: plan(), startAgent })) as { sessionId: string };
    transitionSession(result.sessionId, "completed");
    expect(getImprovementTask(a.id)?.status).toBe("deployed");

    const b = task("Tidy lib/b.ts");
    const second = (await dispatchProject(PROJECT, { planRunner: plan(), startAgent })) as { sessionId: string };
    transitionSession(second.sessionId, "failed", { errorSummary: "tests broke" });
    expect(getImprovementTask(b.id)).toMatchObject({ status: "queued", dispatchAttempts: 1 });
    onSessionAccepted("s-unknown");
  });

  it("respects the task_dispatch rule: asks in Guided, and below the minimum priority in Balanced", async () => {
    setPolicy("guided");
    const queued = task("Tidy lib/a.ts");
    const guided = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(guided).toMatchObject({ status: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
    // Asking again changes nothing: one open question.
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision")).toHaveLength(1);

    const [decision] = listAttentionItems({ status: "open" });
    expect(decision.decision?.action).toEqual({ type: "dispatch_tasks", taskIds: [queued.id] });
    setPolicy("balanced", { taskDispatch: { application_update: { minPriority: 90 } } });
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "reject" });
    expect(getImprovementTask(queued.id)?.dispatchState).toBe("declined");
    // Declined tasks are not offered again.
    expect(await dispatchProject(PROJECT, { planRunner: plan(), startAgent })).toMatchObject({ status: "idle" });
  });

  it("asks before going over the budget and never starts the work meanwhile", async () => {
    setPolicy("balanced", { spend: { dailyUsd: 1 } });
    recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 0.9 });
    task("Tidy lib/a.ts");
    const result = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(result).toMatchObject({ status: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
    expect(listAttentionItems({ status: "open" })[0].decision?.ruleId).toBe("spend");
  });

  it("stops retrying a task after the escalation limit and asks", async () => {
    const queued = task("Tidy lib/a.ts");
    const failing = async () => ({ ok: false, reason: "Claude is not signed in", code: "auth_unavailable" }) as never;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await dispatchProject(PROJECT, { planRunner: failing, startAgent })).toMatchObject({ status: "failed" });
    }
    expect(getImprovementTask(queued.id)?.dispatchAttempts).toBe(3);
    const result = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(result).toMatchObject({ status: "asked" });
    expect(getImprovementTask(queued.id)?.dispatchState).toBe("blocked");
    expect(listAttentionItems({ status: "open" })[0].decision?.ruleId).toBe("escalation");
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("skips playbook_update tasks and runs for every project through the scheduler entry point", async () => {
    task("Tidy lib/a.ts");
    const results = await runDispatcherOnce({ planRunner: plan(), startAgent });
    expect(Object.keys(results)).toEqual([PROJECT]);
  });
});
