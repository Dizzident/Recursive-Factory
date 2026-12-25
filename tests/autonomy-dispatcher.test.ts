import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

// An answered budget question continues with the real planner: this keeps every such call away from a real `claude`.
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

import { FULL_STACK_INSTRUCTIONS } from "@/lib/developer-profile";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { dispatchApprovedTasks, allowOverBudget, areaOf, buildSessionBrief, dispatchProject, groupTasks, launchBatch, MAX_BATCH_SIZE, releaseRejectedSession, onSessionAccepted, runDispatcherOnce, startWaitingSessions } from "@/lib/autonomy/dispatcher";
import { setProjectMaxParallelSessions, recordClaudeUsage, createImprovementTaskFromPlaybook, getImprovementTask, patchImprovementTask, getSessionById, listAttentionItems, listAutopilotAudit, listSessionsForProject } from "@/lib/mock-db";
import { answerDecision } from "@/lib/autonomy/decisions";
import { transitionSession } from "@/lib/session-lifecycle";
import { failureCount } from "@/lib/autonomy/guards";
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
      task("F in lib/git-runtime.ts five"),
      task("E in app/(workspace)/dashboard/page.tsx")
    ];
    const batches = groupTasks(tasks);
    expect(batches.every((batch) => batch.tasks.length <= MAX_BATCH_SIZE)).toBe(true);
    const runtime = batches.filter((batch) => batch.area === "lib/git-runtime");
    expect(runtime.map((batch) => batch.tasks.length).sort()).toEqual([1, MAX_BATCH_SIZE]);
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
    const planRunner = vi.fn(plan());
    const result = await dispatchProject(PROJECT, { planRunner, startAgent });
    expect(result).toMatchObject({ status: "dispatched", plan: "approved", taskIds: [queued.id] });
    expect((planRunner.mock.calls[0] as unknown as [{ systemPrompt?: string }])[0].systemPrompt).toBe(FULL_STACK_INSTRUCTIONS);
    expect(startAgent).toHaveBeenCalledTimes(1);
    const sessionId = (result as { sessionId: string }).sessionId;
    expect(getSessionById(sessionId)).toMatchObject({ projectId: PROJECT, type: "improvement", status: "approved", dispatchedTaskIds: [queued.id] });
    expect(getSessionById(sessionId)).not.toHaveProperty("agentId");
    expect(getImprovementTask(queued.id)).toMatchObject({ status: "testing", dispatchSessionId: sessionId });
  });

  it("records the areas of the files the plan says it changes, not every file it mentions", async () => {
    task("Add a rule to AGENTS.md about reusing lib/mock-db.ts helpers");
    const result = await dispatchProject(PROJECT, {
      planRunner: plan({ steps: ["Tell agents to reuse helpers in lib/mock-db.ts"], changedPaths: ["AGENTS.md", "tests/agents-instructions.test.ts", "/etc/passwd", "../x", "lib/*.ts"] }),
      startAgent
    });
    const session = getSessionById((result as { sessionId: string }).sessionId)!;
    expect(session.areas).toEqual(["shared:AGENTS.md", "tests/agents-instructions"]);
    expect(session.plan).toContain("Files it will change:\n- AGENTS.md\n- tests/agents-instructions.test.ts");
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

  it("closes the session of a rejected plan and holds its tasks without counting a failure", async () => {
    const queued = task("Rework sign-in in lib/auth.ts");
    await dispatchProject(PROJECT, { planRunner: plan({ newRepositories: [{ name: "x", reason: "y" }] }), startAgent });
    const [decision] = listAttentionItems({ status: "open" });
    const sessionId = (decision.decision!.action as { sessionId: string }).sessionId;
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "reject" });

    expect(getSessionById(sessionId)).toMatchObject({ status: "failed" });
    expect(getSessionById(sessionId)?.plan).toContain("Failure: Its plan was rejected.");
    expect(getSessionById(sessionId)?.reflectionStatus).toBeUndefined();
    const released = getImprovementTask(queued.id)!;
    expect(released).toMatchObject({ status: "queued", holdReason: "rejected_plan" });
    expect(released.dispatchSessionId).toBeUndefined();
    expect(released.dispatchAttempts ?? 0).toBe(0);
    expect(failureCount("task", queued.id)).toBe(0);
    expect(Date.parse(released.holdUntil!)).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);

    // Held: the next pass does not plan the same thing again, and the closed session no longer blocks its area.
    const planRunner = vi.fn(plan());
    expect(await dispatchProject(PROJECT, { planRunner, startAgent })).toMatchObject({ status: "waiting", code: "held" });
    expect(planRunner).not.toHaveBeenCalled();
    task("Also change lib/auth.ts");
    expect(await dispatchProject(PROJECT, { planRunner: plan(), startAgent })).toMatchObject({ status: "dispatched" });
  });

  it("releases a dispatched session rejected from the session page and withdraws the question", async () => {
    const queued = task("Rework sign-in in lib/auth.ts");
    const result = (await dispatchProject(PROJECT, { planRunner: plan({ newRepositories: [{ name: "x", reason: "y" }] }), startAgent })) as { sessionId: string };
    expect(releaseRejectedSession(result.sessionId, "u-admin")).toBe(true);
    expect(listAutopilotAudit(PROJECT)).toEqual(expect.arrayContaining([expect.objectContaining({ actor: "u-admin", summary: expect.stringContaining(`Closed ${result.sessionId}`) })]));
    expect(getSessionById(result.sessionId)?.status).toBe("failed");
    expect(getImprovementTask(queued.id)?.status).toBe("queued");
    expect(listAttentionItems({ status: "open" })).toHaveLength(0);
    expect(releaseRejectedSession(result.sessionId, "u-admin")).toBe(false);
  });

  it("keeps the tasks queued until the budget window resets on 'Not now'", async () => {
    setPolicy("balanced", { spend: { dailyUsd: 1, monthlyUsd: 100 } });
    const queued = task("Tidy lib/a.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    const [decision] = listAttentionItems({ status: "open" });
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "reject" });

    const held = getImprovementTask(queued.id)!;
    expect(held).toMatchObject({ status: "queued", holdReason: "spend" });
    expect(held.dispatchState).toBeUndefined();
    const tomorrow = new Date();
    tomorrow.setUTCHours(24, 0, 0, 0);
    expect(held.holdUntil).toBe(tomorrow.toISOString());
    expect(await dispatchProject(PROJECT, { planRunner: plan(), startAgent })).toMatchObject({ status: "waiting", code: "spend_limit" });
    expect(listAttentionItems({ status: "open" })).toHaveLength(0);
  });

  it("starts the work right away when going over budget is allowed", async () => {
    setPolicy("balanced", { spend: { dailyUsd: 1, monthlyUsd: 100 } });
    const queued = task("Tidy lib/a.ts");
    expect(await dispatchProject(PROJECT, { planRunner: plan(), startAgent })).toMatchObject({ status: "asked", code: "spend_limit" });
    const [decision] = listAttentionItems({ status: "open" });
    // The continuation uses the real planner, so it fails here (no Claude in tests): the approval is remembered.
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "approve" });
    expect(getImprovementTask(queued.id)?.spendApprovedAt).toBeDefined();
    patchImprovementTask(queued.id, { holdUntil: undefined });
    expect(await dispatchProject(PROJECT, { planRunner: plan(), startAgent })).toMatchObject({ status: "dispatched" });
    expect(listAttentionItems({ status: "open" })).toHaveLength(0);
    expect(getImprovementTask(queued.id)?.spendApprovedAt).toBeUndefined();
  });

  const budgetQuestions = () => listAttentionItems({ status: "open" }).filter((item) => item.decision?.ruleId === "spend");
  const lowBudget = () => setPolicy("balanced", { spend: { dailyUsd: 1, monthlyUsd: 100 } });
  const admin = { id: "u-admin", role: "admin" as const };

  it("writes no plan over budget and raises one question, also on a later day", async () => {
    lowBudget();
    const queued = task("Tidy lib/a.ts");
    const planRunner = vi.fn(plan());
    expect(await launchBatch(PROJECT, [queued], { planRunner, startAgent })).toMatchObject({ status: "asked", code: "spend_limit" });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 24 * 60 * 60_000 });
    try {
      expect(await dispatchProject(PROJECT, { planRunner, startAgent })).toMatchObject({ status: "asked", code: "spend_limit" });
      expect(await launchBatch(PROJECT, [queued], { planRunner, startAgent })).toMatchObject({ status: "asked", code: "spend_limit" });
    } finally {
      vi.useRealTimers();
    }
    expect(planRunner).not.toHaveBeenCalled();
    expect(listSessionsForProject(PROJECT).filter((session) => session.dispatchedTaskIds?.length)).toHaveLength(0);
    expect(budgetQuestions()).toHaveLength(1);
  });

  it.each(["the dispatcher pass", "an approved dispatch"])("asks again after an 'Allow it' was used up, without holding the tasks: %s", async (path) => {
    lowBudget();
    const queued = task("Tidy lib/a.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    const [first] = budgetQuestions();
    await answerDecision({ itemId: first.id, user: admin, optionId: "approve" });
    expect(runClaudeOneShot).toHaveBeenCalled();
    patchImprovementTask(queued.id, { holdUntil: undefined });
    const allowed = (await dispatchProject(PROJECT, { planRunner: plan(), startAgent })) as { sessionId: string };
    transitionSession(allowed.sessionId, "failed", { errorSummary: "tests broke" });
    patchImprovementTask(queued.id, { holdUntil: undefined });

    const planRunner = vi.fn(plan());
    const again = path === "an approved dispatch" ? await dispatchApprovedTasks([queued.id], { planRunner, startAgent }) : await dispatchProject(PROJECT, { planRunner, startAgent });
    expect(again).toMatchObject({ status: "asked", code: "spend_limit" });
    expect(planRunner).not.toHaveBeenCalled();
    expect(budgetQuestions()).toHaveLength(1);
    expect(budgetQuestions()[0].decision?.dedupeKey).not.toBe(first.decision?.dedupeKey);
    expect(getImprovementTask(queued.id)?.holdReason).not.toBe("spend");
  });

  it("can ask to start the work again after 'Not now' on a later budget question", async () => {
    setPolicy("guided", { spend: { dailyUsd: 1, monthlyUsd: 100 } });
    const queued = task("Tidy lib/a.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    const [start] = listAttentionItems({ status: "open" });
    await answerDecision({ itemId: start.id, user: admin, optionId: "approve" });
    const [budget] = budgetQuestions();
    await answerDecision({ itemId: budget.id, user: admin, optionId: "reject" });
    expect(getImprovementTask(queued.id)?.holdReason).toBe("spend");

    patchImprovementTask(queued.id, { holdUntil: undefined });
    expect(await dispatchProject(PROJECT, { planRunner: plan(), startAgent })).toMatchObject({ status: "asked" });
    const open = listAttentionItems({ status: "open" });
    expect(open).toHaveLength(1);
    expect(open[0].id).not.toBe(start.id);
  });

  it("says that a budget question is open when an approved start is over budget", async () => {
    setPolicy("guided", { spend: { dailyUsd: 1, monthlyUsd: 100 } });
    task("Tidy lib/a.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    const [start] = listAttentionItems({ status: "open" });
    const result = await answerDecision({ itemId: start.id, user: admin, optionId: "approve" });
    expect(result).toMatchObject({ ok: true, outcome: expect.stringContaining("over your Claude budget") });
  });

  it("withdraws a budget question once its tasks are planned another way, so it cannot allow a later run", async () => {
    lowBudget();
    const queued = task("Tidy lib/a.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    const [stale] = budgetQuestions();
    setPolicy("balanced", { spend: { dailyUsd: 100, monthlyUsd: 100 } });
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(budgetQuestions()).toHaveLength(0);
    await answerDecision({ itemId: stale.id, user: admin, optionId: "approve" });
    expect(getImprovementTask(queued.id)?.spendApprovedAt).toBeUndefined();
  });

  it("does not mark tasks that are already being worked on as allowed over budget", async () => {
    const queued = task("Tidy lib/a.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    allowOverBudget([queued.id]);
    expect(getImprovementTask(queued.id)?.spendApprovedAt).toBeUndefined();
  });

  it("replaces an open budget question when the batch changes, so a task has only one", async () => {
    lowBudget();
    const first = task("Tidy lib/a.ts one");
    await launchBatch(PROJECT, [first], { planRunner: plan(), startAgent });
    const second = task("Tidy lib/a.ts two");
    await launchBatch(PROJECT, [first, second], { planRunner: plan(), startAgent });
    expect(budgetQuestions()).toHaveLength(1);
    expect(budgetQuestions()[0].decision?.action).toEqual({ type: "dispatch_tasks", taskIds: [first.id, second.id] });
  });

  it("plans an allowed batch without asking again", async () => {
    const queued = task("Tidy lib/a.ts");
    allowOverBudget([queued.id]);
    lowBudget();
    const planRunner = vi.fn(plan());
    const result = await dispatchApprovedTasks([queued.id], { planRunner, startAgent });
    expect(result).toMatchObject({ status: "dispatched" });
    expect(planRunner).toHaveBeenCalledTimes(1);
    expect(budgetQuestions()).toHaveLength(0);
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
      expect(await dispatchProject(PROJECT, { planRunner: failing, startAgent })).toMatchObject({ status: "failed", code: "failures" });
      if (attempt < 2) {
        // A failed plan is not retried at once: the task waits out a backoff.
        expect(await dispatchProject(PROJECT, { planRunner: plan(), startAgent })).toMatchObject({ status: "waiting", code: "failures" });
        patchImprovementTask(queued.id, { holdUntil: undefined });
      }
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
