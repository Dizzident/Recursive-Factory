/**
 * While the host updater waits to replace the app (lib/host-updater/quiesce.ts), nothing new starts that the switch
 * would cut off: no scheduled job (but the one the updater's scheduler check needs), no merge, no playbook run (owners'
 * reviews are playbook runs), no workflow step and no planning (decision 0061). Each test also shows that the same
 * call does start without the request, so that a passing test is not a call that never starts anything.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { getDb } from "@/lib/db/connection";
import { runIntegration } from "@/lib/integration";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { createSession, getSessionById, getSystemSettings, listAttentionItems, patchSession, setProjectMaxParallelSessions, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { UPDATE_WAITING_PLAN_JOB, queuePlanJob } from "@/lib/plan-job";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import { registerJob, runDueJobsOnce, unregisterJob } from "@/lib/scheduler";
import { advanceRun, startRun } from "@/lib/workflows/engine";
import { getRun } from "@/lib/workflows/store";

import { PROJECT, clearBusyProject } from "./autonomy-helpers";
import { makePlaybook } from "./playbooks-helpers";
import { makePassableTempDir, makeTempDir } from "./temp";
import { approve, customDefinition, installOwners, reviewLoopSteps } from "./workflows-helpers";

let statusDir: string;
const iso = (offset: number) => `${new Date(Date.now() + offset).toISOString().slice(0, 19)}Z`;
/** The updater's request, as it writes it. */
const ask = () => writeFileSync(join(statusDir, "quiesce.json"), JSON.stringify({ since: iso(-60_000), until: iso(30 * 60_000) }));
const release = () => writeFileSync(join(statusDir, "quiesce.json"), JSON.stringify({ since: iso(-60 * 60_000), until: iso(-60_000) }));

beforeEach(() => {
  statusDir = makeTempDir("rf-gates-");
  vi.stubEnv("RF_UPDATER_STATUS_DIR", statusDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("scheduled jobs", () => {
  const runs = (key: string) => (getDb().prepare("SELECT COUNT(*) AS count FROM job_runs WHERE job_key = ?").get(key) as { count: number }).count;
  const due = (key: string) =>
    getDb()
      .prepare(
        `INSERT INTO scheduled_jobs (job_key, enabled, schedule_kind, timezone, next_run_at, updated_at) VALUES (?, 1, 'daily_midnight', 'UTC', ?, ?)
         ON CONFLICT(job_key) DO UPDATE SET enabled = 1, next_run_at = excluded.next_run_at`
      )
      .run(key, new Date(Date.now() - 60_000).toISOString(), new Date().toISOString());

  it("waits while the updater waits, then runs once; the job marked for updates runs all along", async () => {
    let gated = 0;
    let during = 0;
    registerJob({ key: "test_gated_job", scheduleKind: "daily_midnight", isEnabled: () => true, run: async () => (gated++, { status: "success", output: "ok" }) });
    registerJob({ key: "test_during_job", scheduleKind: "daily_midnight", isEnabled: () => true, duringUpdate: true, run: async () => (during++, { status: "success", output: "ok" }) });
    try {
      due("test_gated_job");
      due("test_during_job");
      ask();
      await runDueJobsOnce();
      expect(gated).toBe(0);
      expect(runs("test_gated_job")).toBe(0);
      expect(during).toBe(1);
      release();
      await runDueJobsOnce();
      expect(gated).toBe(1);
    } finally {
      unregisterJob("test_gated_job");
      unregisterJob("test_during_job");
    }
  });
});

describe("merges", () => {
  beforeEach(() => {
    const codeRoot = makePassableTempDir("rf-gates-code-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
    expect(getSystemSettings().sourceCodeRoot).toBe(codeRoot);
    clearBusyProject();
    setProjectMaxParallelSessions(PROJECT, 2);
  });

  function queued() {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Work on rf/session-g" });
    setSessionPlan(session.id, "Steps:\n1. Do it");
    patchSession(session.id, { branchName: "rf/session-g" });
    transitionSessionStatus(session.id, "completed");
    const now = new Date().toISOString();
    patchSession(session.id, { integrationState: { status: "queued", attempts: 0, queuedAt: now, updatedAt: now } });
    return session.id;
  }
  const prepareFailed = () => listAttentionItems().filter((item) => item.projectId === PROJECT && item.title === "The integration branch could not be prepared");

  it("starts none: the session stays queued and the integration branch is not touched", async () => {
    const id = queued();
    ask();
    expect(await runIntegration(PROJECT, { mode: "real" })).toEqual([]);
    expect(getSessionById(id)!.integrationState).toMatchObject({ status: "queued", attempts: 0 });
    expect(prepareFailed()).toEqual([]);
    expect(getProjectIntegrationState(PROJECT).status).not.toBe("attention");
  });

  it("starts one without the request (this test's control: here the checkout is missing, so preparing it fails)", async () => {
    queued();
    await runIntegration(PROJECT, { mode: "real" });
    expect(prepareFailed()).toHaveLength(1);
  });
});

describe("playbook runs and owners' reviews", () => {
  it("refuses a new run with update_waiting, and starts it without the request", async () => {
    const playbook = makePlaybook();
    const oneShot = vi.fn(async () => ({ ok: true as const, text: "{}", costUsd: 0 }));
    ask();
    expect(startPlaybookRun(playbook.id, { trigger: "schedule" }, { oneShot: oneShot as never })).toEqual({ ok: false, reason: "update_waiting" });
    expect(startPlaybookRun(playbook.id, { trigger: "manual", userId: "u-admin" }, { oneShot: oneShot as never })).toEqual({ ok: false, reason: "update_waiting" });
    release();
    expect(startPlaybookRun(playbook.id, { trigger: "manual", userId: "u-admin" }, { oneShot: oneShot as never }).ok).toBe(true);
    await waitForBackgroundJobsForTests();
  });
});

describe("workflow steps", () => {
  it("advances no step while the updater waits, and goes on afterwards", async () => {
    installOwners();
    const run = startRun({ definition: customDefinition(reviewLoopSteps(2)), trigger: { kind: "manual", key: "gates" }, title: "Gate run" }).run;
    const oneShot = vi.fn(async () => ({ ok: true as const, text: JSON.stringify(approve()), costUsd: 0.01 }));
    ask();
    const waited = (await advanceRun(run.id, { deps: { owner: { oneShot } } }))!;
    expect(oneShot).not.toHaveBeenCalled();
    expect(waited.states).toEqual(getRun(run.id)!.states);
    expect(Object.values(waited.states).every((state) => state.status !== "running" && state.status !== "done")).toBe(true);
    release();
    const done = (await advanceRun(run.id, { deps: { owner: { oneShot } } }))!;
    expect(oneShot).toHaveBeenCalled();
    expect(done.status).toBe("completed");
  });
});

describe("planning", () => {
  it("queues no plan, and says why on the session", () => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Plan this" });
    ask();
    expect(queuePlanJob({ sessionId: session.id, requesterId: "u-admin", refinement: "", requestId: "r1" })).toBe("update_waiting");
    expect(getSessionById(session.id)!.planJob).toMatchObject({ state: "failed", error: UPDATE_WAITING_PLAN_JOB });
  });
});
