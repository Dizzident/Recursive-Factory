/** The closed operation list: each gate, cap and re-check, with a fake agent start. No Claude call. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { noteHostUnreachable, resetHostBackoffForTests } from "@/lib/agent-host/backoff";
import { requestDecision } from "@/lib/autonomy/decisions";
import { failureCount, recordFailure } from "@/lib/autonomy/guards";
import { holdNewTasks, NEW_TASKS_HELD_REASON, pauseDispatch, releaseNewTasks } from "@/lib/dispatch/pause";
import { noteUsageLimit } from "@/lib/dispatch/usage-limit";
import { isSlotReserved, resetReservedSlotsForTests } from "@/lib/parallel/capacity";
import { createImprovementTaskFromPlaybook, deactivateUser, getAttentionItem, getImprovementTask, getSessionById, listAttentionItems, listAutopilotAudit, listImprovementTasks, patchImprovementTask, patchSession, recordClaudeUsage, teamManagerStateKey, transitionSessionStatus, writeMetadataValue, readMetadataValue, createSession, getSystemSettings, setProjectMaxParallelSessions, updateSystemSettings } from "@/lib/mock-db";
import { NOTHING_ACCEPTED, TEAM_MANAGER_GATES } from "@/lib/team-manager/gates";
import type { GateLetter } from "@/lib/team-manager/gates";
import { NUDGE_MESSAGE, OPERATION_GATES, runOperation, TEAM_OPERATIONS } from "@/lib/team-manager/operations";
import type { OperationContext, OperationRequest, TeamOperation } from "@/lib/team-manager/operations";
import { clearBusyProject, setPolicy } from "./autonomy-helpers";
import { context, FACTORY, installFactory, later, session } from "./team-manager-helpers";

const live = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock("@/lib/claude/runtime-session-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/runtime-session-service")>()),
  hasLiveRuntimeForAppSession: (id: string) => live.ids.has(id)
}));
const planned = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/lib/plan-job", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plan-job")>()),
  queuePlanJob: (input: Record<string, unknown>) => {
    planned.push(input);
    return "queued";
  }
}));

const started: Array<{ sessionId: string; message?: string }> = [];
const start = vi.fn(async (input: { sessionId: string; message?: string }) => {
  started.push(input);
  return { ok: true as const, runtimeSessionId: "rt", alreadyRunning: false };
});

beforeEach(() => {
  installFactory();
  clearBusyProject(FACTORY);
  live.ids.clear();
  planned.length = 0;
  started.length = 0;
  start.mockClear();
  resetHostBackoffForTests();
  resetReservedSlotsForTests();
});

const ctx = (options: Parameters<typeof context>[0] = {}) => context({ start: { start }, ...options });
let made = 0;
const task = (title = `Fix it ${(made += 1)}`) => createImprovementTaskFromPlaybook({ projectId: FACTORY, title, detail: "d", recommendation: "r" })!;
const without = (letter: GateLetter) => Object.freeze({ ...TEAM_MANAGER_GATES, [letter]: false });
const recur = (context: OperationContext, kind: "task_held", targets: number) => {
  context.state.history[kind] = Object.fromEntries(Array.from({ length: targets }, (_, index) => [`t${index}`, new Date().toISOString()]));
  return context;
};

/** For each operation: a state in which it would succeed. */
function ready(operation: TeamOperation): { request: OperationRequest; prepare: (context: OperationContext) => void } {
  switch (operation) {
    case "resume": {
      const s = session({ turn: "working" });
      return { request: { operation, targetId: s.id }, prepare: () => {} };
    }
    case "nudge": {
      const s = session({ turn: "idle", dispatched: ["it-1"] });
      live.ids.add(s.id);
      return { request: { operation, targetId: s.id }, prepare: () => {} };
    }
    case "retry_plan": {
      const s = session({ status: "refining" });
      patchSession(s.id, { planJob: { id: "job-1", state: "failed", error: "e", requesterId: "u-admin", refinement: "keep", queuedAt: "x", updatedAt: "x" } });
      return { request: { operation, targetId: s.id }, prepare: () => {} };
    }
    case "requeue": {
      const t = task();
      patchImprovementTask(t.id, { status: "testing", dispatchSessionId: "s-gone" });
      return { request: { operation, targetId: t.id }, prepare: () => {} };
    }
    case "queue_fix":
      return { request: { operation, targetId: "task_held", title: "Stop re-planning", detail: "d", recommendation: "r", evidence: ["task_held:t0"] }, prepare: (context) => void recur(context, "task_held", 2) };
    case "propose_policy":
      return { request: { operation, targetId: "task_held", area: "architecture", title: "A rule", detail: "d" }, prepare: (context) => void recur(context, "task_held", 3) };
    case "set_priority": {
      const t = task();
      patchImprovementTask(t.id, { priority: 70 });
      return { request: { operation, targetId: t.id, priority: 75, reason: "older" }, prepare: () => {} };
    }
  }
}

const decisions = () => listAttentionItems({ projectIds: [FACTORY] }).filter((item) => item.kind === "decision").map((item) => [item.id, item.status]);

describe("the operation list", () => {
  it.each(TEAM_OPERATIONS)("%s runs when accepted, is recorded in the audit list and stored", async (operation) => {
    const { request, prepare } = ready(operation);
    const c = ctx();
    prepare(c);
    const result = await runOperation(request, c);
    expect(result).toMatchObject({ ok: true });
    expect(c.state.actions.map((action) => action.operation)).toEqual([operation]);
    expect(listAutopilotAudit(FACTORY, 20).some((entry) => entry.ruleId === "team_manager" && entry.summary === (result as { summary: string }).summary)).toBe(true);
  });

  it.each(TEAM_OPERATIONS)("%s does nothing when its choice was not accepted", async (operation) => {
    const { request, prepare } = ready(operation);
    const before = listImprovementTasks("all");
    for (const gates of [without(OPERATION_GATES[operation]), NOTHING_ACCEPTED]) {
      const c = ctx({ gates });
      prepare(c);
      expect(await runOperation(request, c)).toEqual({ ok: false, reason: "A person has not accepted this operation." });
    }
    expect(start).not.toHaveBeenCalled();
    expect(planned).toEqual([]);
    expect(listImprovementTasks("all")).toEqual(before);
  });

  it("refuses anything outside the list", async () => {
    for (const operation of ["delete", "approve_plan", "accept_work", "push", "clear_stop", "answer_decision", "__proto__", "constructor"]) {
      expect(await runOperation({ operation, targetId: "x" } as unknown as OperationRequest, ctx())).toEqual({ ok: false, reason: "Not a Team Manager operation." });
    }
    expect([...TEAM_OPERATIONS].sort()).toEqual(["nudge", "propose_policy", "queue_fix", "requeue", "resume", "retry_plan", "set_priority"]);
  });

  it("caps each operation per run and per target, across restarts", async () => {
    const sessions = [session({ turn: "working" }), session({ turn: "working" }), session({ turn: "working" })];
    setPolicy("balanced", { spend: { dailyUsd: 1000, monthlyUsd: 10_000 } }, FACTORY);
    const c = ctx();
    expect((await runOperation({ operation: "resume", targetId: sessions[0].id }, c)).ok).toBe(true);
    expect((await runOperation({ operation: "resume", targetId: sessions[1].id }, c)).ok).toBe(true);
    expect(await runOperation({ operation: "resume", targetId: sessions[2].id }, c)).toEqual({ ok: false, reason: "The limit for one run is reached." });

    const t = task();
    patchImprovementTask(t.id, { status: "testing", dispatchSessionId: "s-gone" });
    expect((await runOperation({ operation: "requeue", targetId: t.id }, ctx())).ok).toBe(true);
    patchImprovementTask(t.id, { status: "testing", dispatchSessionId: "s-gone-again" });
    // A new run, reading the stored state.
    expect(await runOperation({ operation: "requeue", targetId: t.id }, ctx())).toEqual({ ok: false, reason: "Already tried as often as allowed." });
  });

  it("counts a resume like automatic recovery does, and stops at the escalation limit", async () => {
    const s = session({ turn: "working" });
    await runOperation({ operation: "resume", targetId: s.id }, ctx());
    expect(failureCount("resume", s.id)).toBe(1);
    const other = session({ turn: "working" });
    for (let index = 0; index < 10; index += 1) recordFailure("resume", other.id);
    expect(await runOperation({ operation: "resume", targetId: other.id }, ctx())).toMatchObject({ ok: false, reason: expect.stringContaining("a person decides") });
  });

  it("re-reads the record, so a state that changed since detection is refused", async () => {
    const s = session({ turn: "working" });
    transitionSessionStatus(s.id, "completed");
    expect(await runOperation({ operation: "resume", targetId: s.id }, ctx())).toEqual({ ok: false, reason: "The session is not executing any more." });
    const idle = session({ turn: "working", dispatched: ["it-1"] });
    expect(await runOperation({ operation: "nudge", targetId: idle.id }, ctx())).toEqual({ ok: false, reason: "The agent is not idle any more." });
    const t = task();
    patchImprovementTask(t.id, { status: "testing", dispatchSessionId: session().id });
    expect(await runOperation({ operation: "requeue", targetId: t.id }, ctx())).toEqual({ ok: false, reason: "Its session still exists." });
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses a record of another project", async () => {
    const t = createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", title: "Theirs", detail: "d", recommendation: "r" })!;
    patchImprovementTask(t.id, { status: "testing", dispatchSessionId: "s-gone" });
    expect(await runOperation({ operation: "requeue", targetId: t.id }, ctx())).toEqual({ ok: false, reason: "The task is not in this project." });
    expect(await runOperation({ operation: "set_priority", targetId: t.id, priority: 1, reason: "" }, ctx())).toEqual({ ok: false, reason: "The task is not in this project." });
  });

  it("refuses work for a person who lost access", async () => {
    const running = ready("resume");
    const failed = ready("retry_plan");
    deactivateUser("u-admin");
    expect(await runOperation(running.request, ctx())).toMatchObject({ ok: false, reason: expect.stringContaining("no longer has access") });
    expect(await runOperation(failed.request, ctx())).toMatchObject({ ok: false, reason: expect.stringContaining("no longer has access") });
    expect(planned).toEqual([]);
  });

  it("retries no failed plan of a session while the project holds new tasks", async () => {
    const { request } = ready("retry_plan");
    holdNewTasks(FACTORY, "rework");
    expect(await runOperation(request, ctx())).toEqual({ ok: false, reason: NEW_TASKS_HELD_REASON });
    expect(planned).toEqual([]);
    releaseNewTasks(FACTORY);
    expect((await runOperation(request, ctx())).ok).toBe(true);
  });

  it("does not retry a manual plan while a decision about the session is open", async () => {
    const { request } = ready("retry_plan");
    requestDecision({ projectId: FACTORY, dedupeKey: "p", title: "p", question: "?", context: "", options: [], ruleId: "x", action: { type: "approve_plan", sessionId: request.targetId as string } });
    expect(await runOperation(request, ctx())).toEqual({ ok: false, reason: "A decision about it waits for a person." });
    expect(planned).toEqual([]);
  });

  it("leaves a session or task alone while a person's decision is open, and answers no decision", async () => {
    const s = ready("resume");
    const n = ready("nudge");
    const r = ready("requeue");
    for (const [key, action] of [
      ["a", { type: "accept_work", sessionId: s.request.targetId as string }],
      ["b", { type: "agent_question", sessionId: n.request.targetId as string }],
      ["c", { type: "dispatch_tasks", taskIds: [r.request.targetId as string] }]
    ] as const) {
      requestDecision({ projectId: FACTORY, dedupeKey: key, title: key, question: "?", context: "", options: [], ruleId: "hard_stop:credentials", action: action as never });
    }
    const before = decisions();
    for (const entry of [s, n, r]) {
      expect(await runOperation(entry.request, ctx())).toEqual({ ok: false, reason: "A decision about it waits for a person." });
    }
    expect(decisions()).toEqual(before);
    expect(getAttentionItem(before[0]![0])?.status).toBe("open");
  });

  it.each(["resume", "nudge", "retry_plan", "requeue"] as const)("starts no %s while paused, over the usage limit or over budget", async (operation) => {
    const { request } = ready(operation);
    pauseDispatch(FACTORY, "holiday", "u-admin");
    expect(await runOperation(request, ctx())).toEqual({ ok: false, reason: "New work is paused for this project." });
    const { resumeDispatch } = await import("@/lib/dispatch/pause");
    resumeDispatch(FACTORY);
    setPolicy("balanced", { spend: { dailyUsd: 0.01, monthlyUsd: 0.01 } }, FACTORY);
    recordClaudeUsage({ projectId: FACTORY, source: "session", costUsd: 1 });
    expect(await runOperation(request, ctx())).toMatchObject({ ok: false, reason: expect.stringMatching(/budget|limit/i) });
    setPolicy("balanced", { spend: { dailyUsd: 1000, monthlyUsd: 10_000 } }, FACTORY);
    noteUsageLimit("Claude usage limit reached", new Date(later(3).getTime() - 60_000));
    expect(await runOperation(request, ctx())).toEqual({ ok: false, reason: "The Claude usage limit is reached." });
    expect(start).not.toHaveBeenCalled();
    expect(planned).toEqual([]);
  });

  it("nudges with fixed wording, only a session the autopilot started and no owner is reviewing", async () => {
    const mine = session({ turn: "idle" });
    live.ids.add(mine.id);
    expect(await runOperation({ operation: "nudge", targetId: mine.id }, ctx())).toEqual({ ok: false, reason: "Only sessions the autopilot started are nudged." });
    const gone = session({ turn: "idle", dispatched: ["it-1"] });
    expect(await runOperation({ operation: "nudge", targetId: gone.id }, ctx())).toEqual({ ok: false, reason: "No agent process runs for it." });
    const { createPlaybookRun } = await import("@/lib/mock-db");
    const reviewed = ready("nudge");
    createPlaybookRun({ playbookId: context().playbook.id, trigger: "event", owner: { kind: "review", asker: { type: "system" }, sessionId: reviewed.request.targetId as string } });
    expect(await runOperation(reviewed.request, ctx())).toEqual({ ok: false, reason: "An owner is reviewing its work." });
    const { request } = ready("nudge");
    await runOperation(request, ctx());
    expect(started).toEqual([expect.objectContaining({ sessionId: request.targetId, message: NUDGE_MESSAGE })]);
  });

  it("releases only the hold of a failed plan, and keeps the requester and note of a manual one", async () => {
    const t = task();
    patchImprovementTask(t.id, { dispatchAttempts: 2, holdReason: "failure", holdUntil: later(10).toISOString() });
    expect((await runOperation({ operation: "retry_plan", targetId: t.id }, ctx())).ok).toBe(true);
    expect(getImprovementTask(t.id)).toMatchObject({ status: "queued", dispatchAttempts: 2 });
    expect(getImprovementTask(t.id)?.holdUntil).toBeUndefined();

    const rejected = task("Rejected");
    patchImprovementTask(rejected.id, { holdReason: "rejected_plan", holdUntil: later(10).toISOString() });
    expect((await runOperation({ operation: "retry_plan", targetId: rejected.id }, ctx())).ok).toBe(false);
    expect(getImprovementTask(rejected.id)?.holdUntil).toBeDefined();

    const costly = ready("retry_plan");
    patchSession(costly.request.targetId as string, { planJob: { ...getSessionById(costly.request.targetId as string)!.planJob!, stoppedAtCap: true } });
    expect(await runOperation(costly.request, ctx())).toEqual({ ok: false, reason: "Its plan reached the limit of one plan; a person decides." });

    const manual = ready("retry_plan");
    await runOperation(manual.request, ctx());
    expect(planned).toEqual([expect.objectContaining({ requesterId: "u-admin", refinement: "keep" })]);
  });

  it("queues an owner-approved, labelled fix that still asks on a safety topic, and only for a systemic cause", async () => {
    const one = recur(ctx(), "task_held", 1);
    expect(await runOperation(ready("queue_fix").request, one)).toEqual({ ok: false, reason: "One case is not a systemic cause." });
    const c = recur(ctx(), "task_held", 2);
    await runOperation({ operation: "queue_fix", targetId: "task_held", title: "Rotate the access token", detail: "d", recommendation: "r", evidence: ["task_held:t0"] }, c);
    const made = listImprovementTasks("queued").find((entry) => entry.description.startsWith("Team Manager fix:"))!;
    expect(made).toMatchObject({ ownerApproved: true, labels: ["team-manager"], askBeforeStart: { categories: expect.arrayContaining(["credentials"]) } });
    expect(made.reflectionText).toContain("Evidence:\n- task_held:t0");
  });

  it("files a policy proposal once, not owner-approved and asking a person, and tracks it until decided", async () => {
    const c = recur(ctx(), "task_held", 3);
    const { request } = ready("propose_policy");
    expect((await runOperation(request, c)).ok).toBe(true);
    const made = listImprovementTasks("queued").find((entry) => entry.description.startsWith("Policy proposal (Architect):"))!;
    expect(made.ownerApproved).toBeUndefined();
    expect(made.askBeforeStart).toBeDefined();
    expect(made.labels).toEqual(["team-manager", "architecture", "policy-proposal"]);
    const next = recur(ctx(), "task_held", 3);
    expect(await runOperation(request, next)).toMatchObject({ ok: false });
    expect(next.state.policy).toHaveLength(1);
  });

  it("does not let a priority change start, delay an urgent task or leave the range", async () => {
    const t = task();
    patchImprovementTask(t.id, { priority: 10 });
    setPolicy("balanced", { taskDispatch: { application_update: { mode: "auto", minPriority: 50 } } }, FACTORY);
    expect(await runOperation({ operation: "set_priority", targetId: t.id, priority: 60, reason: "" }, ctx())).toEqual({ ok: false, reason: "That would change whether it starts without a person." });
    expect(await runOperation({ operation: "set_priority", targetId: t.id, priority: 81, reason: "" }, ctx())).toMatchObject({ ok: false });
    expect(await runOperation({ operation: "set_priority", targetId: t.id, priority: 1.5, reason: "" }, ctx())).toMatchObject({ ok: false });
    const urgent = task("Urgent");
    patchImprovementTask(urgent.id, { priority: 100 });
    expect(await runOperation({ operation: "set_priority", targetId: urgent.id, priority: 40, reason: "" }, ctx())).toEqual({ ok: false, reason: "An urgent task keeps its priority." });
    expect((await runOperation({ operation: "set_priority", targetId: t.id, priority: 30, reason: "" }, ctx())).ok).toBe(true);
    expect(getImprovementTask(t.id)).toMatchObject({ priority: 30, status: "queued" });
  });

  it("never changes a session's plan or acceptance", async () => {
    const s = session({ status: "refining" });
    for (const operation of TEAM_OPERATIONS) await runOperation({ operation, targetId: s.id, title: "t", detail: "d", recommendation: "r", evidence: ["e"], priority: 1, reason: "", area: "security" } as unknown as OperationRequest, ctx());
    expect(getSessionById(s.id)).toMatchObject({ status: "refining", plan: s.id ? expect.stringContaining("Add the toggle") : "" });
  });

  // Each of these reaches one re-check by itself: the exact reason says which.
  const expectRefused = async (request: OperationRequest, reason: string, c: OperationContext = ctx()) => {
    expect(await runOperation(request, c)).toEqual({ ok: false, reason });
  };
  const held = (title?: string) => {
    const t = task(title);
    patchImprovementTask(t.id, { holdReason: "failure", holdUntil: later(10).toISOString() });
    return t;
  };
  const lost = () => {
    const t = task();
    patchImprovementTask(t.id, { status: "testing", dispatchSessionId: "s-gone" });
    return t;
  };

  it.each(["resume", "nudge"] as const)("does not %s while the agent host is unreachable", async (operation) => {
    const { request } = ready(operation);
    const c = ctx();
    noteHostUnreachable(c.now.getTime());
    await expectRefused(request, "The agent host is unreachable.", c);
    expect(start).not.toHaveBeenCalled();
  });

  it("does not resume a session that only waits, and counts no failure when the host does not answer", async () => {
    await expectRefused({ operation: "resume", targetId: session({ turn: "idle" }).id }, "It is not interrupted any more.");
    const s = session({ turn: "working" });
    const down = async () => ({ ok: false as const, reason: "no socket", hostUnreachable: true });
    await expectRefused({ operation: "resume", targetId: s.id }, "The agent host is unreachable.", ctx({ start: { start: down } }));
    expect(failureCount("resume", s.id)).toBe(0);
    const old = async () => ({ ok: false as const, reason: "The agent host is too old.", hostOutdated: true });
    await expectRefused({ operation: "resume", targetId: s.id }, "The agent host is too old.", ctx({ start: { start: old } }));
    expect(failureCount("resume", s.id)).toBe(0);
  });

  it("does not nudge an agent idle for too short a time, one being integrated, or one whose owner lost access", async () => {
    const { request } = ready("nudge");
    await expectRefused(request, "The agent has not been idle long enough.", ctx({ now: new Date() }));
    for (const status of ["queued", "merging", "awaiting_review", "escalated"] as const) {
      patchSession(request.targetId as string, { integrationState: { status } as never });
      await expectRefused(request, "Its work is being integrated or waits for a person.");
    }
    patchSession(request.targetId as string, { integrationState: undefined });
    deactivateUser("u-admin");
    await expectRefused(request, "Its owner no longer has access to the project.");
    expect(start).not.toHaveBeenCalled();
  });

  it("retries only a plan that failed, of this project", async () => {
    const running = session({ status: "refining" });
    patchSession(running.id, { planJob: { id: "job-2", state: "queued", requesterId: "u-admin", refinement: "keep", queuedAt: "x", updatedAt: "x" } });
    await expectRefused({ operation: "retry_plan", targetId: running.id }, "Its plan has not failed.");
    const theirs = createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", title: "Theirs", detail: "d", recommendation: "r" })!;
    patchImprovementTask(theirs.id, { holdReason: "failure", holdUntil: later(10).toISOString() });
    await expectRefused({ operation: "retry_plan", targetId: theirs.id }, "The task is not in this project.");
    expect(planned).toEqual([]);
  });

  it("keeps the hold of a failed task while new tasks are on hold", async () => {
    const t = held("Held project");
    holdNewTasks(FACTORY, "rework");
    await expectRefused({ operation: "retry_plan", targetId: t.id }, NEW_TASKS_HELD_REASON);
    expect(getImprovementTask(t.id)?.holdUntil).toBeDefined();
  });

  it("keeps the hold of a task that failed too often, waits on a decision, or may not start work", async () => {
    const often = held("Often");
    for (let index = 0; index < 10; index += 1) recordFailure("task", often.id);
    await expectRefused({ operation: "retry_plan", targetId: often.id }, "It failed too often; a person decides.");
    const asked = held("Asked");
    requestDecision({ projectId: FACTORY, dedupeKey: "h", title: "h", question: "?", context: "", options: [], ruleId: "x", action: { type: "dispatch_tasks", taskIds: [asked.id] } });
    await expectRefused({ operation: "retry_plan", targetId: asked.id }, "A decision about it waits for a person.");
    const paused = held("Paused");
    pauseDispatch(FACTORY, "holiday", "u-admin");
    await expectRefused({ operation: "retry_plan", targetId: paused.id }, "New work is paused for this project.");
    for (const entry of [often, asked, paused]) expect(getImprovementTask(entry.id)?.holdUntil).toBeDefined();
  });

  it("requeues only a task that lost its session and has not failed too often", async () => {
    await expectRefused({ operation: "requeue", targetId: task("Waiting").id }, "The task has not lost a session.");
    const often = lost();
    for (let index = 0; index < 10; index += 1) recordFailure("task", often.id);
    await expectRefused({ operation: "requeue", targetId: often.id }, "It failed too often; a person decides.");
    expect(getImprovementTask(often.id)).toMatchObject({ status: "testing", dispatchSessionId: "s-gone" });
  });

  it("needs evidence for a fix, and enough cases and no earlier record for a policy proposal", async () => {
    const fix = ready("queue_fix").request as Extract<OperationRequest, { operation: "queue_fix" }>;
    await expectRefused({ ...fix, evidence: [] }, "A fix task needs evidence.", recur(ctx(), "task_held", 2));
    const { request } = ready("propose_policy");
    await expectRefused(request, "The problem has not recurred often enough.", recur(ctx(), "task_held", 2));
    expect((await runOperation(request, recur(ctx(), "task_held", 3))).ok).toBe(true);
    const again = recur(ctx(), "task_held", 3);
    again.state.attempts = {}; // as if the attempt had not been stored
    await expectRefused(request, "A proposal for this kind of problem is already on record.", again);
  });

  it("records no policy proposal when an open task already has its title", async () => {
    task("Policy proposal (Architect): A rule");
    const c = recur(ctx(), "task_held", 3);
    await expectRefused(ready("propose_policy").request, "An open task with that title exists.", c);
    expect(c.state.policy).toEqual([]);
  });

  it("changes a priority only for a task waiting in the queue, and only to another value", async () => {
    await expectRefused({ operation: "set_priority", targetId: lost().id, priority: 1, reason: "" }, "The task is not waiting in the queue.");
    const t = task("Same");
    patchImprovementTask(t.id, { priority: 20 });
    await expectRefused({ operation: "set_priority", targetId: t.id, priority: 20, reason: "" }, "It already has that priority.");
  });

  it.each(["not json", "[]", "7", "\"text\""])("does nothing, and keeps the record, when the stored record reads %s", async (stored) => {
    writeMetadataValue(teamManagerStateKey(FACTORY), stored);
    for (const operation of TEAM_OPERATIONS) {
      const { request, prepare } = ready(operation);
      const c = ctx();
      prepare(c);
      await expectRefused(request, "The stored record of earlier attempts cannot be read.", c);
    }
    expect(start).not.toHaveBeenCalled();
    expect(planned).toEqual([]);
    expect(readMetadataValue(teamManagerStateKey(FACTORY))).toBe(stored);
  });

  it("puts a task whose session failed back through the dispatcher's own failure path", async () => {
    const t = task();
    const failed = session({ dispatched: [t.id] });
    patchImprovementTask(t.id, { status: "testing", dispatchSessionId: failed.id });
    transitionSessionStatus(failed.id, "failed");
    expect((await runOperation({ operation: "requeue", targetId: t.id }, ctx())).ok).toBe(true);
    expect(getImprovementTask(t.id)).toMatchObject({ status: "queued", holdReason: "failure", dispatchAttempts: 1 });
    expect(getImprovementTask(t.id)?.holdUntil).toBeDefined();
    expect(getImprovementTask(t.id)?.dispatchSessionId).toBeUndefined();
    expect(failureCount("task", t.id)).toBe(1);
    expect(listAutopilotAudit(FACTORY, 20).some((entry) => entry.summary === `Session ${failed.id} failed; its tasks went back to the queue`)).toBe(true);
  });

  describe("a nudge and the session limit", () => {
    const idle = () => {
      const s = session({ turn: "idle", dispatched: ["it-1"] });
      live.ids.add(s.id);
      return s;
    };
    const globalCap = (globalMaxParallelSessions: number) => {
      const current = getSystemSettings();
      updateSystemSettings({ storagePath: current.sourceCodeRoot, githubAppSettings: current.githubAppSettings, globalMaxParallelSessions });
    };
    const full = { ok: false, reason: "No session slot is free." };

    it("is refused, and not counted, while the project's limit is full", async () => {
      const waiting = idle();
      setProjectMaxParallelSessions(FACTORY, 1);
      const busy = session({ turn: "working" });
      const c = ctx();
      expect(await runOperation({ operation: "nudge", targetId: waiting.id }, c)).toEqual(full);
      expect(start).not.toHaveBeenCalled();
      expect(c.state.attempts).toEqual({});
      expect(c.done).toEqual({});
      transitionSessionStatus(busy.id, "completed");
      expect((await runOperation({ operation: "nudge", targetId: waiting.id }, c)).ok).toBe(true);
    });

    it("is refused while the cap over all projects is full", async () => {
      const waiting = idle();
      setProjectMaxParallelSessions(FACTORY, 4);
      globalCap(1);
      const elsewhere = createSession({ projectId: "p-recursive-core", userId: "u-admin", initialPrompt: "Other work" });
      transitionSessionStatus(elsewhere.id, "executing");
      expect(await runOperation({ operation: "nudge", targetId: waiting.id }, ctx())).toEqual(full);
      expect(start).not.toHaveBeenCalled();
    });

    it("cannot give the last free slot to two sessions, even while the first is still starting", async () => {
      const first = idle();
      const second = idle();
      setProjectMaxParallelSessions(FACTORY, 1);
      let finish!: () => void;
      const slow = vi.fn(() => new Promise<{ ok: true; runtimeSessionId: string; alreadyRunning: boolean }>((resolve) => (finish = () => resolve({ ok: true, runtimeSessionId: "rt", alreadyRunning: false }))));
      const c = ctx({ start: { start: slow } });
      const pending = runOperation({ operation: "nudge", targetId: first.id }, c);
      expect(await runOperation({ operation: "nudge", targetId: second.id }, c)).toEqual(full);
      finish();
      expect((await pending).ok).toBe(true);
      expect(slow).toHaveBeenCalledTimes(1);
      // The fake marks no turn, so the slot is free again: the hold lasts only as long as the start.
      expect(isSlotReserved(first.id)).toBe(false);
    });

    it("releases the slot when the start fails", async () => {
      const waiting = idle();
      const broken = async () => {
        throw new Error("boom");
      };
      expect(await runOperation({ operation: "nudge", targetId: waiting.id }, ctx({ start: { start: broken } }))).toEqual({ ok: false, reason: "The operation failed." });
      expect(isSlotReserved(waiting.id)).toBe(false);
    });
  });
});
