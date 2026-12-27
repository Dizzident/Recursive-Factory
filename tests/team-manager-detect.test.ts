/** Each kind of stuck work is found from the app's records, and not found without it (fixed clock). */
import { beforeEach, describe, expect, it } from "vitest";

import { requestDecision } from "@/lib/autonomy/decisions";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { recordFailure } from "@/lib/autonomy/guards";
import { holdNewTasks, pauseDispatch, resumeDispatch } from "@/lib/dispatch/pause";
import { writeDispatcherStatus } from "@/lib/dispatch/status";
import { createImprovementTaskFromPlaybook, patchImprovementTask, getSessionById, patchSession } from "@/lib/mock-db";
import { detectStuck } from "@/lib/team-manager/detect";
import type { FindingKind } from "@/lib/team-manager/detect";
import { saveRun } from "@/lib/workflows/store";
import { startRun } from "@/lib/workflows/engine";
import { getDefinition } from "@/lib/workflows/store";
import { FACTORY, installFactory, later, session } from "./team-manager-helpers";
import { clearBusyProject, clearQueuedTasks } from "./autonomy-helpers";

beforeEach(() => {
  installFactory();
});

const found = (kind: FindingKind, now: Date, previous: Parameters<typeof detectStuck>[1] = {}) =>
  detectStuck(FACTORY, previous, now).findings.filter((finding) => finding.kind === kind);

const task = (title: string) => createImprovementTaskFromPlaybook({ projectId: FACTORY, title, detail: "d", recommendation: "r" })!;

describe("stuck work", () => {
  it("finds an approved session that waited too long", () => {
    const waiting = session({ status: "approved" });
    patchSession(waiting.id, { waitReason: "No free slot" });
    expect(found("waiting_approved", later(1))).toEqual([]);
    expect(found("waiting_approved", later(3))[0]).toMatchObject({ targetId: waiting.id, state: "approved", cause: "It is waiting: No free slot" });
  });

  it("tells an interrupted session from an idle one, and leaves a session with an open question alone", () => {
    const interrupted = session({ turn: "working" });
    const idle = session({ turn: "idle" });
    const asked = session({ turn: "idle" });
    requestDecision({ projectId: FACTORY, dedupeKey: "q", title: "Q", question: "?", context: "", options: [], ruleId: "x", action: { type: "agent_question", sessionId: asked.id } });
    expect(found("interrupted_session", later(0.5))).toEqual([]);
    expect(found("idle_session", later(0.5))).toEqual([]);
    expect(found("interrupted_session", later(2)).map((finding) => [finding.targetId, finding.operation])).toEqual([[interrupted.id, "resume"]]);
    expect(found("idle_session", later(2)).map((finding) => [finding.targetId, finding.operation])).toEqual([[idle.id, "nudge"]]);
  });

  it("finds work sent back more than twice", () => {
    const twice = session();
    const often = session();
    for (let index = 0; index < 2; index += 1) recordFailure("checks", twice.id);
    for (let index = 0; index < 3; index += 1) recordFailure("checks", often.id);
    expect(found("sent_back_often", later(0)).map((finding) => finding.targetId)).toEqual([often.id]);
  });

  it("finds a repeated integration conflict", () => {
    const once = session();
    const twice = session();
    const at = new Date().toISOString();
    patchSession(once.id, { integrationState: { status: "conflict", attempts: 1, queuedAt: at, updatedAt: at } });
    patchSession(twice.id, { integrationState: { status: "conflict", attempts: 2, queuedAt: at, updatedAt: at } });
    expect(found("integration_conflict", later(0)).map((finding) => finding.targetId)).toEqual([twice.id]);
  });

  it.each([
    ["merging", "It is being combined now."],
    ["conflict", "It conflicts with other work."],
    ["checks_failed", "The checks failed."],
    ["changes_requested", "The review asked for changes."],
    ["awaiting_review", "It is waiting for a review."],
    ["escalated", "It is waiting for a person."]
  ] as const)("says where an integration that keeps failing stands (%s) in words", (status, sentence) => {
    const stuck = session();
    const at = new Date().toISOString();
    patchSession(stuck.id, { integrationState: { status, attempts: 2, queuedAt: at, updatedAt: at } });
    const [finding] = found("integration_conflict", later(0));
    expect(finding!.cause).toBe(`Combining its branch failed or was sent back 2 times. ${sentence}`);
    expect(finding!.cause).not.toContain("now:");
  });

  it("finds a failed plan proposal and offers one retry", () => {
    const planning = session({ status: "refining" });
    patchSession(planning.id, { planJob: { id: "job-1", state: "failed", error: "Planner timed out", requesterId: "u-admin", refinement: "", queuedAt: "x", updatedAt: "x" } });
    expect(found("plan_failed", later(0))[0]).toMatchObject({ targetId: planning.id, state: "job:job-1", operation: "retry_plan" });
    patchSession(planning.id, { planJob: { ...getSessionById(planning.id)!.planJob!, stoppedAtCap: true } });
    expect(found("plan_failed", later(0))[0]).not.toHaveProperty("operation");
  });

  it("finds plans that fail the same way twice, not ones that fail differently", () => {
    const same = task("Same");
    const different = task("Different");
    for (const [entry, reasons] of [
      [same, ["timeout", "timeout"]],
      [different, ["timeout", "bad output"]]
    ] as const) {
      patchImprovementTask(entry.id, { dispatchAttempts: 2, holdReason: "failure", holdUntil: later(5).toISOString() });
      for (const reason of reasons) {
        recordAutopilotEvent({ projectId: FACTORY, ruleId: "escalation", kind: "blocked", summary: `Could not plan work for ${entry.id}`, outcome: reason, refs: { taskIds: entry.id } });
      }
    }
    expect(found("plan_failing_twice", later(0)).map((finding) => finding.targetId)).toEqual([same.id]);
  });

  it("finds a task held or re-planned repeatedly", () => {
    const once = task("Once");
    const held = task("Held");
    const replanned = task("Replanned");
    patchImprovementTask(once.id, { dispatchAttempts: 1 });
    patchImprovementTask(held.id, { dispatchAttempts: 3 });
    patchImprovementTask(replanned.id, { ownerReplans: 2 });
    expect(found("task_held", later(0)).map((finding) => finding.targetId).sort()).toEqual([held.id, replanned.id].sort());
  });

  it("finds a task whose session is gone or failed", () => {
    const gone = task("Gone");
    const failed = task("Failed");
    const running = task("Running");
    patchImprovementTask(gone.id, { status: "testing", dispatchSessionId: "s-missing" });
    patchImprovementTask(failed.id, { status: "testing", dispatchSessionId: session({ status: "failed" }).id });
    patchImprovementTask(running.id, { status: "testing", dispatchSessionId: session().id });
    expect(found("lost_session", later(0)).map((finding) => finding.targetId).sort()).toEqual([gone.id, failed.id].sort());
  });

  it("finds a workflow run that failed in the last day", () => {
    const { run } = startRun({ definition: getDefinition(FACTORY, "incident")!, trigger: { kind: "manual", key: "k" }, title: "Incident" });
    expect(found("workflow_failed", later(0))).toEqual([]);
    saveRun({ ...run, status: "failed", finishedAt: new Date().toISOString() });
    expect(found("workflow_failed", later(1)).map((finding) => finding.targetId)).toEqual([run.id]);
    expect(found("workflow_failed", later(30))).toEqual([]);
  });

  it("finds a dispatcher that keeps giving the same reason with free slots, unless a person paused it", () => {
    clearBusyProject(FACTORY);
    clearQueuedTasks();
    task("Waiting");
    writeDispatcherStatus(FACTORY, { lastCheckAt: "a", nextCheckAt: "b", intervalMs: 1, code: "failures", queueDepth: 1 });
    const first = detectStuck(FACTORY, {}, later(0));
    expect(first.findings.filter((finding) => finding.kind === "dispatch_stuck")).toEqual([]);
    expect(found("dispatch_stuck", later(1), { dispatch: first.dispatch })).toEqual([]);
    expect(found("dispatch_stuck", later(3), { dispatch: first.dispatch })).toHaveLength(1);
    pauseDispatch(FACTORY, "holiday", "u-admin");
    expect(found("dispatch_stuck", later(3), { dispatch: first.dispatch })).toEqual([]);
    resumeDispatch(FACTORY);
    expect(found("dispatch_stuck", later(3), { dispatch: first.dispatch })).toHaveLength(1);
    holdNewTasks(FACTORY, "rework", "u-admin");
    expect(found("dispatch_stuck", later(3), { dispatch: first.dispatch })).toEqual([]);
  });

  it("finds a decision open for over a day without quoting any title", () => {
    requestDecision({ projectId: FACTORY, dedupeKey: "open", title: "Merge it", question: "?", context: "", options: [], ruleId: "x", action: { type: "record_only", topic: "merge" } });
    requestDecision({ projectId: FACTORY, dedupeKey: "private", title: "Secret plan", question: "?", context: "", options: [], ruleId: "x", membersOnly: true, action: { type: "record_only", topic: "deploy" } });
    expect(found("decision_open", later(1))).toEqual([]);
    const titles = found("decision_open", later(25)).map((finding) => finding.title);
    expect(titles).toHaveLength(2);
    for (const title of titles) expect(title).toMatch(/^A decision has been open for over a day \(/);
    expect(titles.join()).not.toMatch(/Secret plan|Merge it/);
  });
});
