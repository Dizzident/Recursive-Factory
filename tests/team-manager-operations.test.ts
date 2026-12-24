/** The closed operation list: each gate, cap and re-check, with a fake agent start. No Claude call. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { requestDecision } from "@/lib/autonomy/decisions";
import { failureCount, recordFailure } from "@/lib/autonomy/guards";
import { pauseDispatch } from "@/lib/dispatch/pause";
import { noteUsageLimit } from "@/lib/dispatch/usage-limit";
import { createImprovementTaskFromPlaybook, deactivateUser, getAttentionItem, getImprovementTask, getSessionById, listAttentionItems, listAutopilotAudit, listImprovementTasks, patchImprovementTask, patchSession, recordClaudeUsage, transitionSessionStatus } from "@/lib/mock-db";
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
});

const ctx = (options: Parameters<typeof context>[0] = {}) => context({ start: { start }, ...options });
const task = (title = "Fix it") => createImprovementTaskFromPlaybook({ projectId: FACTORY, title, detail: "d", recommendation: "r" })!;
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
    expect(await runOperation({ operation: "set_priority", targetId: t.id, priority: 60, reason: "" }, ctx())).toEqual({ ok: false, reason: "That would make it start without a person." });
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
});
