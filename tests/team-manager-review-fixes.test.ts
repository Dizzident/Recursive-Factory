/** Ways past the Team Manager's limits that a review of it-725 found. No Claude call. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision } from "@/lib/autonomy/decisions";
import { noteUsageLimit } from "@/lib/dispatch/usage-limit";
import { CI_WATCH_SOURCE, createImprovementTaskFromPlaybook, getImprovementTask, patchImprovementTask, recordClaudeUsage, setPlaybookEnabled } from "@/lib/mock-db";
import { getDb } from "@/lib/db/connection";
import { gatherEvidence } from "@/lib/team-manager/advise";
import { detectStuck } from "@/lib/team-manager/detect";
import { TEAM_MANAGER_GATES } from "@/lib/team-manager/gates";
import { runOperation } from "@/lib/team-manager/operations";
import { readState, writeState } from "@/lib/team-manager/store";
import { decideWithOwner, workflowOwner } from "@/lib/workflows/owner";
import { ensureDeliveryRun } from "@/lib/workflows/delivery";
import { installWorkflowTemplates } from "@/lib/workflows/resume";
import { getRun, updateRun } from "@/lib/workflows/store";
import { clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";
import { makeTempDir } from "./temp";
import { context, FACTORY, installFactory, later, session, teamManager } from "./team-manager-helpers";

const live = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock("@/lib/claude/runtime-session-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/runtime-session-service")>()),
  hasLiveRuntimeForAppSession: (id: string) => live.ids.has(id)
}));

const start = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rt", alreadyRunning: false }));
const ctx = () => context({ start: { start } });

beforeEach(() => {
  installFactory();
  installWorkflowTemplates();
  clearBusyProject(FACTORY);
  clearQueuedTasks();
  setPlaybookEnabled(teamManager().id, true);
  live.ids.clear();
  start.mockClear();
});

let count = 0;
const task = () => createImprovementTaskFromPlaybook({ projectId: FACTORY, title: `Task ${(count += 1)}`, detail: "d", recommendation: "r" })!;
const ask = (key: string, action: unknown, title = key) =>
  requestDecision({ projectId: FACTORY, dedupeKey: key, title, question: "?", context: "", options: [], ruleId: "x", action: action as never });
const waits = { ok: false, reason: "A decision about it waits for a person." };

describe("decisions that name a run, not a session", () => {
  it("does not nudge or resume a session whose workflow asks whether to try again", async () => {
    const idle = session({ turn: "idle", dispatched: ["it-1"] });
    live.ids.add(idle.id);
    const working = session({ turn: "working" });
    for (const s of [idle, working]) ask(`w-${s.id}`, { type: "workflow_step", runId: ensureDeliveryRun(s).id, stepId: "checks" });
    expect(await runOperation({ operation: "nudge", targetId: idle.id }, ctx())).toEqual(waits);
    expect(await runOperation({ operation: "resume", targetId: working.id }, ctx())).toEqual(waits);
    expect(start).not.toHaveBeenCalled();
  });

  it("treats a workflow decision whose run is gone as about anything", async () => {
    const s = session({ turn: "working" });
    ask("gone", { type: "workflow_step", runId: "wr-gone", stepId: "checks" });
    expect(await runOperation({ operation: "resume", targetId: s.id }, ctx())).toEqual(waits);
  });

  it.each(["dispatch_tasks", "owners_review_dispute"] as const)("changes no priority and re-queues nothing while a %s decision is open", async (type) => {
    const queued = task();
    patchImprovementTask(queued.id, { priority: 20 });
    const lost = task();
    patchImprovementTask(lost.id, { status: "testing", dispatchSessionId: "s-gone" });
    ask(type, type === "dispatch_tasks" ? { type, taskIds: [queued.id, lost.id] } : { type, runId: "wr-review" });
    expect(await runOperation({ operation: "set_priority", targetId: queued.id, priority: 30, reason: "" }, ctx())).toEqual(waits);
    expect(await runOperation({ operation: "requeue", targetId: lost.id }, ctx())).toEqual(waits);
    expect(getImprovementTask(queued.id)?.priority).toBe(20);
  });
});

describe("limits", () => {
  it("does not lower a task across the line at which it starts by itself", async () => {
    const t = task();
    patchImprovementTask(t.id, { priority: 60 });
    setPolicy("balanced", { taskDispatch: { application_update: { mode: "auto", minPriority: 50 } } }, FACTORY);
    expect(await runOperation({ operation: "set_priority", targetId: t.id, priority: 40, reason: "" }, ctx())).toEqual({ ok: false, reason: "That would change whether it starts without a person." });
  });

  it("keeps a once-only attempt however many priority changes follow it", () => {
    const state = readState(FACTORY);
    state.updatedAt = new Date().toISOString();
    state.attempts["queue_fix:task_held"] = 1;
    for (let index = 0; index < 600; index += 1) state.attempts[`set_priority:it-${index}:2026-01-01`] = 1;
    state.attempts[`set_priority:it-today:${state.updatedAt.slice(0, 10)}`] = 1;
    writeState(FACTORY, state);
    const stored = readState(FACTORY).attempts;
    expect(stored["queue_fix:task_held"]).toBe(1);
    expect(Object.keys(stored)).toHaveLength(2);
  });

  it("counts work already running in the budget before it starts more", async () => {
    const running = session({ turn: "working" });
    live.ids.add(running.id);
    const other = session({ turn: "working" });
    setPolicy("balanced", { spend: { dailyUsd: 1000, monthlyUsd: 10_000 } }, FACTORY);
    const { estimateSessionCostUsd } = await import("@/lib/autonomy/guards");
    const one = estimateSessionCostUsd(FACTORY, later(3));
    setPolicy("balanced", { spend: { dailyUsd: one * 1.5, monthlyUsd: one * 100 } }, FACTORY);
    expect(await runOperation({ operation: "resume", targetId: other.id }, ctx())).toMatchObject({ ok: false, reason: expect.stringMatching(/budget|limit/i) });
  });

  it("asks a person instead of calling for a retry choice when the budget is used up", async () => {
    const run = ensureDeliveryRun(session({ turn: "working" }));
    setPolicy("balanced", { spend: { dailyUsd: 0.01, monthlyUsd: 0.01 } }, FACTORY);
    recordClaudeUsage({ projectId: FACTORY, source: "session", costUsd: 1 });
    const oneShot = vi.fn();
    const choice = await decideWithOwner({ run, step: run.steps[0]!, reasons: ["x"], thread: "" }, { owner: { oneShot } } as never);
    expect(choice.decision).toBe("ask");
    expect(oneShot).not.toHaveBeenCalled();
  });
});

describe("the other two refusals of those fixes", () => {
  it("asks a person instead of calling for a retry choice while the usage limit is reached", async () => {
    const run = ensureDeliveryRun(session({ turn: "working" }));
    noteUsageLimit("Claude usage limit reached");
    const oneShot = vi.fn();
    const choice = await decideWithOwner({ run, step: run.steps[0]!, reasons: ["x"], thread: "" }, { owner: { oneShot } } as never);
    expect(choice.decision).toBe("ask");
    expect(oneShot).not.toHaveBeenCalled();
  });

  it("leaves an audit entry that also names CI watch work out of another record's evidence", async () => {
    const made = task();
    const stored = { ...getImprovementTask(made.id)!, sourceSessionId: CI_WATCH_SOURCE };
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'improvement_task' AND id = ?").run(JSON.stringify(stored), made.id);
    const approved = session({ status: "approved" });
    const entry = { projectId: FACTORY, ruleId: "x", kind: "automatic" as const, outcome: "o" };
    recordAutopilotEvent({ ...entry, summary: "CI-AUDIT-WORDS", refs: { sessionId: approved.id, taskId: made.id } });
    recordAutopilotEvent({ ...entry, summary: "OWN-AUDIT-WORDS", refs: { sessionId: approved.id } });
    const evidence = await gatherEvidence(FACTORY, detectStuck(FACTORY, {}, later(3)).findings, later(3), makeTempDir("tm-audit-"));
    expect(evidence).toContain("OWN-AUDIT-WORDS");
    expect(evidence).not.toContain("CI-AUDIT-WORDS");
  });
});

describe("withdrawing choice E", () => {
  it.each(["change-delivery", "incident", "owners-review"])("takes %s back to the Architect though the playbook and the workflow are already installed", (templateKey) => {
    expect(workflowOwner(FACTORY, templateKey)?.templateKey).toBe("team-manager-owner");
    expect(workflowOwner(FACTORY, templateKey, { ...TEAM_MANAGER_GATES, E: false })?.templateKey).toBe("architect-owner");
  });
});

describe("text the report and the prompt leave out", () => {
  const text = (findings: ReturnType<typeof detectStuck>["findings"]) => JSON.stringify(findings);

  it("quotes no decision title", () => {
    ask("d", { type: "record_only", topic: "merge" }, "Work keeps failing: SECRET-WORDS");
    const found = detectStuck(FACTORY, {}, later(30)).findings;
    expect(found.map((finding) => finding.kind)).toContain("decision_open");
    expect(text(found)).not.toContain("SECRET-WORDS");
  });

  it("quotes nothing of a CI watch task, its session or its workflow run, nor sends it to the model", async () => {
    const made = task();
    const stored = { ...getImprovementTask(made.id)!, sourceSessionId: CI_WATCH_SOURCE, description: "CI-WORDS title", dispatchAttempts: 4 };
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'improvement_task' AND id = ?").run(JSON.stringify(stored), made.id);
    const approved = session({ status: "approved", dispatched: [made.id], prompt: "CI-WORDS brief" });
    const run = ensureDeliveryRun(approved);
    updateRun(run.id, (fresh) => {
      fresh.status = "failed";
      fresh.states.checks = { status: "done", outcome: "failed", attempts: 1, rounds: 0, detail: "CI-WORDS detail" };
    });
    expect(getRun(run.id)?.title).toContain("CI-WORDS");
    const found = detectStuck(FACTORY, {}, later(3)).findings;
    expect(found.map((finding) => finding.kind)).toEqual(expect.arrayContaining(["waiting_approved", "task_held", "workflow_failed"]));
    expect(text(found)).not.toContain("CI-WORDS");
    const held = found.filter((finding) => finding.kind !== "workflow_failed");
    for (const finding of held) expect(finding.cause).toBe("Its text is held back. Open it in the app.");
    const evidence = await gatherEvidence(FACTORY, found, later(3), makeTempDir("tm-ci-"));
    expect(evidence).toContain(`workflow_failed:${run.id}`);
    expect(evidence).not.toContain("CI-WORDS");
  });
});

