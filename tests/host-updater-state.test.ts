/**
 * What scripts/host-updater-state.mjs calls busy. It reads the app's records outside the data layer, so every case here
 * is made with the app's own functions: a change to how the app stores them fails these tests.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error -- plain JavaScript on purpose: it runs in the app container without the app's build.
import { PREPARATION_GRACE_MS as HELPER_GRACE_MS, readState, readStateV2 } from "../scripts/host-updater-state.mjs";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { POLICY_PRESETS } from "@/lib/autonomy/policy";
import { noteAgentTurnEnded, noteAgentWorking } from "@/lib/autonomy/turns";
import { dispatchProject } from "@/lib/autonomy/dispatcher";
import { getDb, resolveDatabasePath } from "@/lib/db/connection";
import { pauseDispatch } from "@/lib/dispatch/pause";
import { getProjectIntegrationState, saveProjectIntegrationState } from "@/lib/integration-state";
import {
  CURRENT_DATA_SCHEMA_VERSION,
  createImprovementTaskFromPlaybook,
  createPlaybookRun,
  createSession,
  patchImprovementTask,
  patchSession,
  recordAgentTurn,
  transitionSessionStatus,
  updatePlaybookRun,
  updateSessionReflectionStatus,
  writeMetadataValue
} from "@/lib/mock-db";
import { queuePlanJob } from "@/lib/plan-job";
import { registerJob, runDueJobsOnce, unregisterJob } from "@/lib/scheduler";
import { PREPARATION_GRACE_MS } from "@/lib/session-workspace";
import { startRun } from "@/lib/workflows/engine";
import { builtinDefinition, updateRun } from "@/lib/workflows/store";
import { CHANGE_DELIVERY } from "@/lib/workflows/templates";

import { setPolicy } from "./autonomy-helpers";
import { makePlaybook } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

const PROJECT = "p-recursive-core";
const script = resolve(__dirname, "..", "scripts", "host-updater-state.mjs");

interface State {
  projectId: string;
  integration: { status: string; head: string | null };
  dataSchemaVersion: number;
  busy: string[];
}

const started = () => new Date(Date.now() - 60_000).toISOString();
const state = (options: { since?: string; now?: number; projectId?: string } = {}): State =>
  readState({ dbPath: resolveDatabasePath(), projectId: options.projectId ?? PROJECT, since: options.since ?? started(), now: options.now });
const busy = (options?: Parameters<typeof state>[0]) => state(options).busy;
/** Past the preparation window, so only what stays busy by itself is left. */
const later = () => Date.now() + PREPARATION_GRACE_MS + 60_000;

const session = () => createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "work" });
const task = () => createImprovementTaskFromPlaybook({ projectId: PROJECT, title: "Do a thing", detail: "d", recommendation: "r" })!;

/** The seeded project may already hold work in progress; end it so each case stands alone. */
function quiet(): void {
  for (const row of getDb().prepare("SELECT id FROM records WHERE type = 'session'").all() as Array<{ id: string }>) {
    transitionSessionStatus(row.id, "completed", { skipReflection: true });
    updateSessionReflectionStatus(row.id, "completed");
  }
}

beforeEach(() => {
  quiet();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an idle app", () => {
  it("is not busy, and reports the integration state and schema version", () => {
    expect(state()).toEqual({
      projectId: PROJECT,
      integration: { status: "empty", head: null },
      dataSchemaVersion: Number(CURRENT_DATA_SCHEMA_VERSION),
      busy: []
    });
  });

  it("changes nothing in the database", () => {
    task();
    getDb().pragma("wal_checkpoint(TRUNCATE)");
    const digest = () => createHash("sha256").update(readFileSync(resolveDatabasePath())).digest("hex");
    const before = digest();
    const version = getDb().pragma("data_version", { simple: true });
    state();
    expect(digest()).toBe(before);
    expect(getDb().pragma("data_version", { simple: true })).toBe(version);
  });

  it("keeps the preparation window in step with the app's", () => {
    expect(HELPER_GRACE_MS).toBe(PREPARATION_GRACE_MS);
  });
});

describe("each busy kind", () => {
  it("a task being planned, whatever its status, until the mark is cleared", () => {
    const made = task();
    patchImprovementTask(made.id, { dispatchState: "planning" });
    expect(busy()).toEqual(["planning_task"]);
    patchImprovementTask(made.id, { status: "rejected" });
    expect(busy()).toEqual(["planning_task"]);
    patchImprovementTask(made.id, { dispatchState: undefined });
    expect(busy()).toEqual([]);
  });

  it("a planning mark while dispatch is paused; the next pass clears it", async () => {
    const made = task();
    patchImprovementTask(made.id, { dispatchState: "planning" });
    pauseDispatch(PROJECT, "test");
    expect(busy()).toEqual(["planning_task"]);
    await dispatchProject(PROJECT);
    expect(busy()).toEqual([]);
  });

  it("a task the autopilot declined or blocked is not busy", () => {
    const made = task();
    for (const dispatchState of ["declined", "blocked"] as const) {
      patchImprovementTask(made.id, { dispatchState });
      expect(busy()).toEqual([]);
    }
  });

  it("a playbook run queued or running, owners' reviews included", () => {
    const playbook = makePlaybook({ projectId: PROJECT });
    for (const owner of [undefined, "review" as const]) {
      const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual", ...(owner ? { owner: { kind: owner } as never } : {}) })!;
      expect(busy()).toEqual(["playbook_run"]);
      updatePlaybookRun(run.id, { status: "running" });
      expect(busy()).toEqual(["playbook_run"]);
      for (const status of ["completed", "failed", "stopped_budget", "stopped_timeout"] as const) {
        updatePlaybookRun(run.id, { status });
        expect(busy()).toEqual([]);
      }
    }
  });

  it("a workflow step that is running, also while it waits for a person", () => {
    const definition = builtinDefinition(PROJECT, CHANGE_DELIVERY)!;
    const [step] = definition.steps;
    const { run } = startRun({ definition, trigger: { kind: "manual", key: "k" }, title: "t" });
    expect(busy()).toEqual([]);
    updateRun(run.id, (fresh) => void (fresh.states[step!.id]!.status = "running"));
    expect(busy()).toEqual(["workflow_step"]);
    updateRun(run.id, (fresh) => {
      fresh.status = "waiting";
      fresh.states[step!.id]!.awaitingPerson = true;
    });
    expect(busy()).toEqual(["workflow_step"]);
    for (const status of ["done", "skipped", "waiting"] as const) {
      updateRun(run.id, (fresh) => void (fresh.states[step!.id]!.status = status));
      expect(busy()).toEqual([]);
    }
  });

  it("a planning job queued or running", async () => {
    const made = session();
    expect(queuePlanJob({ sessionId: made.id, requesterId: "u-admin", refinement: "", requestId: "r" })).toBe("queued");
    expect(busy()).toEqual(["plan_job"]);
    // The job finds the session gone from planning and drops itself.
    transitionSessionStatus(made.id, "completed", { skipReflection: true });
    await new Promise((done) => setTimeout(done, 20));
    expect(busy()).toEqual([]);
  });

  it("an integration merge, in any project, and a session queued or merging", () => {
    saveProjectIntegrationState("p-other", { status: "merging", mergedSessionIds: [], queuedSessionIds: [] });
    expect(busy()).toEqual(["integration_merging"]);
    saveProjectIntegrationState("p-other", { status: "ready", mergedSessionIds: [], queuedSessionIds: [] });
    const made = session();
    transitionSessionStatus(made.id, "completed", { skipReflection: true });
    for (const status of ["queued", "merging"] as const) {
      patchSession(made.id, { integrationState: { status, attempts: 0, queuedAt: started(), updatedAt: started() } });
      expect(busy()).toEqual(["integration_merging"]);
    }
    for (const status of ["merged", "conflict", "checks_failed", "changes_requested", "awaiting_review", "escalated"] as const) {
      patchSession(made.id, { integrationState: { status, attempts: 0, queuedAt: started(), updatedAt: started() } });
      expect(busy()).toEqual([]);
    }
  });

  it("the factory project's integration branch needing a person; another project's does not count", () => {
    saveProjectIntegrationState("p-other", { status: "attention", mergedSessionIds: [], queuedSessionIds: [] });
    expect(busy()).toEqual([]);
    saveProjectIntegrationState(PROJECT, { status: "attention", mergedSessionIds: [], queuedSessionIds: [] });
    expect(busy()).toEqual(["integration_attention"]);
  });

  it("reports the factory project's integration head", () => {
    saveProjectIntegrationState(PROJECT, { status: "ready", mergedSessionIds: [], queuedSessionIds: [], head: "a".repeat(40) });
    expect(getProjectIntegrationState(PROJECT).head).toBe("a".repeat(40));
    expect(state().integration).toEqual({ status: "ready", head: "a".repeat(40) });
  });

  it("a running reflection", () => {
    const made = session();
    transitionSessionStatus(made.id, "completed", { skipReflection: true });
    updateSessionReflectionStatus(made.id, "running");
    expect(busy()).toEqual(["reflection"]);
    for (const status of ["pending", "completed", "failed", "skipped"] as const) {
      updateSessionReflectionStatus(made.id, status);
      expect(busy()).toEqual([]);
    }
  });

  it("a scheduled job that started after the app did; an older row is an orphan", async () => {
    let release = () => {};
    let running = () => {};
    const isRunning = new Promise<void>((done) => (running = done));
    registerJob({
      key: "slow",
      scheduleKind: "cron",
      cronExpression: "* * * * *",
      isEnabled: () => true,
      run: () =>
        new Promise((done) => {
          release = () => done({ status: "success" });
          running();
        })
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    await runDueJobsOnce();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    const tick = runDueJobsOnce();
    await isRunning;
    expect(busy()).toEqual(["scheduled_job"]);
    expect(busy({ since: new Date(Date.now() + 1000).toISOString() })).toEqual([]);
    release();
    await tick;
    expect(busy()).toEqual([]);
  });

  it("a session that is starting: no agent turn yet, however long", () => {
    const made = session();
    transitionSessionStatus(made.id, "executing");
    expect(busy()).toEqual(["session_preparing"]);
    expect(busy({ now: later() })).toEqual(["session_preparing"]);
  });

  it("a turn that just ended, for the finished-work check, and not after the window", () => {
    const made = session();
    transitionSessionStatus(made.id, "executing");
    noteAgentTurnEnded(made.id, { subtype: "success" });
    expect(busy()).toEqual(["finished_work_check"]);
    expect(busy({ now: later() })).toEqual([]);
  });

  it("an agent at work counts only while the session changed recently: it survives a restart in the agent host", () => {
    const made = session();
    transitionSessionStatus(made.id, "executing");
    noteAgentWorking(made.id);
    expect(busy()).toEqual(["session_preparing"]);
    expect(busy({ now: later() })).toEqual([]);
  });
});

describe("what it does not know or cannot read", () => {
  it("counts an unknown status as busy", () => {
    const made = task();
    patchImprovementTask(made.id, { dispatchState: "later" as never });
    expect(busy()).toEqual(["unknown_status"]);
    patchImprovementTask(made.id, { dispatchState: undefined });

    const playbook = makePlaybook({ projectId: PROJECT });
    const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    updatePlaybookRun(run.id, { status: "paused" as never });
    expect(busy()).toEqual(["unknown_status"]);
    updatePlaybookRun(run.id, { status: "completed" });

    const definition = builtinDefinition(PROJECT, CHANGE_DELIVERY)!;
    const { run: flow } = startRun({ definition, trigger: { kind: "manual", key: "k" }, title: "t" });
    updateRun(flow.id, (fresh) => void (fresh.states[definition.steps[0]!.id]!.status = "paused" as never));
    expect(busy()).toEqual(["unknown_status"]);
    updateRun(flow.id, (fresh) => void (fresh.states[definition.steps[0]!.id]!.status = "done"));

    const work = session();
    transitionSessionStatus(work.id, "paused" as never, { skipReflection: true });
    expect(busy()).toEqual(["unknown_status"]);
    transitionSessionStatus(work.id, "completed", { skipReflection: true });

    saveProjectIntegrationState(PROJECT, { status: "rebasing" as never, mergedSessionIds: [], queuedSessionIds: [] });
    expect(state().integration.status).toBe("unknown");
    expect(busy()).toEqual(["unknown_status"]);
  });

  it.each(["planJob", "integrationState"] as const)("counts a session with an unknown %s state as busy", (field) => {
    const made = session();
    transitionSessionStatus(made.id, "completed", { skipReflection: true });
    patchSession(made.id, field === "planJob" ? { planJob: { state: "paused" } as never } : { integrationState: { status: "rebasing" } as never });
    expect(busy()).toEqual(["unknown_status"]);
  });

  it("counts an unknown reflection status as busy", () => {
    const made = session();
    transitionSessionStatus(made.id, "completed", { skipReflection: true });
    updateSessionReflectionStatus(made.id, "paused" as never);
    expect(busy()).toEqual(["unknown_status"]);
  });

  it.each([
    ["an unknown agent turn state", { state: "sleeping" as never }],
    ["a session time it cannot read", { state: "idle" as const, endedAt: "yesterday" }]
  ])("counts %s as busy", (_name, turn) => {
    const made = session();
    transitionSessionStatus(made.id, "executing");
    recordAgentTurn(made.id, turn);
    expect(busy({ now: later() })).toEqual(["unknown_status"]);
  });

  it("counts a workflow run with an unknown status as busy, with no step running", () => {
    const definition = builtinDefinition(PROJECT, CHANGE_DELIVERY)!;
    const { run } = startRun({ definition, trigger: { kind: "manual", key: "k" }, title: "t" });
    updateRun(run.id, (fresh) => void (fresh.status = "paused" as never));
    expect(busy()).toEqual(["unknown_status"]);
  });

  it("counts a job run with an unknown status as busy", async () => {
    registerJob({ key: "odd", scheduleKind: "cron", cronExpression: "* * * * *", isEnabled: () => true, run: async () => ({ status: "paused" as never }) });
    vi.useFakeTimers({ toFake: ["Date"] });
    await runDueJobsOnce();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await runDueJobsOnce();
    expect(busy()).toEqual(["unknown_status"]);
  });

  it("counts a running job whose start time it cannot read as running now", async () => {
    let release = () => {};
    let running = () => {};
    const isRunning = new Promise<void>((done) => (running = done));
    registerJob({
      key: "slow",
      scheduleKind: "cron",
      cronExpression: "* * * * *",
      isEnabled: () => true,
      run: () =>
        new Promise((done) => {
          release = () => done({ status: "success" });
          running();
        })
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    await runDueJobsOnce();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    const tick = runDueJobsOnce();
    await isRunning;
    // By hand: the app never writes such a time, so none of its functions can.
    getDb().prepare("UPDATE job_runs SET started_at = 'never'").run();
    expect(busy({ since: new Date(Date.now() + 1000).toISOString() })).toEqual(["scheduled_job"]);
    release();
    await tick;
  });

  it.each(["", "0", "2.5", "newest"])("fails when the data schema version is %j", (version) => {
    writeMetadataValue("data_schema_version", version);
    try {
      expect(() => busy()).toThrow("no data schema version");
    } finally {
      writeMetadataValue("data_schema_version", CURRENT_DATA_SCHEMA_VERSION);
    }
  });

  it("fails when the factory's integration head is not a commit", () => {
    saveProjectIntegrationState(PROJECT, { status: "ready", mergedSessionIds: [], queuedSessionIds: [], head: "main" });
    expect(() => busy()).toThrow("unexpected head");
  });

  it("fails for a project that does not exist, a missing database and a damaged record", () => {
    expect(() => busy({ projectId: "p-nope" })).toThrow();
    expect(() => readState({ dbPath: join(makeTempDir("rf-state-"), "none.db"), projectId: PROJECT, since: started() })).toThrow();
    expect(() => readState({ dbPath: resolveDatabasePath(), projectId: PROJECT, since: "yesterday" })).toThrow();
    writeMetadataValue("integration_state:p-other", "{");
    expect(() => busy()).toThrow();
  });

  it("run as a program it prints one line, or fails with nothing on stdout and no record quoted", () => {
    const args = [script, "--project", PROJECT, "--since", started()];
    const env = { ...process.env, RF_DB_PATH: resolveDatabasePath() } as NodeJS.ProcessEnv;
    const good = spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 20_000 });
    expect(good.status).toBe(0);
    expect(good.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(Object.keys(JSON.parse(good.stdout))).toEqual(["projectId", "integration", "dataSchemaVersion", "busy"]);

    writeMetadataValue("integration_state:p-other", "planted-secret");
    const bad = spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 20_000 });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).not.toContain("planted-secret");
  });
});

describe("format 2, for the updater that deploys (decision 0061)", () => {
  const v2 = (options: { quietSince?: string; now?: number; gated?: boolean } = {}) =>
    readStateV2({ dbPath: resolveDatabasePath(), projectId: PROJECT, since: started(), quietSince: options.quietSince, gated: options.gated, now: options.now });

  it("reports the deploy rule, the schema version, what is busy and when the scheduler last ran a job", () => {
    setPolicy("balanced");
    const answer = v2();
    expect(Object.keys(answer)).toEqual(["projectId", "deploy", "dataSchemaVersion", "busy", "schedulerRanAt"]);
    expect(answer).toMatchObject({ projectId: PROJECT, deploy: "ask", dataSchemaVersion: Number(CURRENT_DATA_SCHEMA_VERSION), busy: [] });
  });

  it.each(POLICY_PRESETS)("reads the deploy rule of the %s preset as the app does, with and without an override", (preset) => {
    for (const overrides of [{}, { deploy: "auto" as const }, { deploy: "ask" as const }]) {
      setPolicy(preset, overrides);
      expect(v2().deploy, `${preset} ${JSON.stringify(overrides)}`).toBe(loadPolicy(PROJECT).rules.deploy);
    }
  });

  it("reads an unreadable policy as ask", () => {
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'intervention_policy' AND id = ?").run("{", PROJECT);
    expect(v2().deploy).toBe("ask");
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'intervention_policy' AND id = ?").run(JSON.stringify({ preset: "autonomous", overrides: { deploy: "yes" } }), PROJECT);
    expect(v2().deploy).toBe("ask");
  });

  it("names an agent at work, however long ago the session changed", () => {
    const made = session();
    transitionSessionStatus(made.id, "executing");
    noteAgentWorking(made.id);
    expect(v2({ now: later() }).busy).toEqual(["agent_turn"]);
    // Format 1 leaves it out: the report-only updater keeps its meaning.
    expect(busy({ now: later() })).toEqual([]);
  });

  it("with --gated, does not wait for sessions queued for a merge, since none starts; a merge already running still counts", () => {
    const made = session();
    transitionSessionStatus(made.id, "completed", { skipReflection: true });
    patchSession(made.id, { integrationState: { status: "queued", attempts: 0, queuedAt: started(), updatedAt: started() } });
    saveProjectIntegrationState(PROJECT, { status: "merging", mergedSessionIds: [], queuedSessionIds: [made.id] });
    expect(v2().busy).toEqual(["integration_merging"]);
    expect(v2({ gated: true }).busy).toEqual([]);
    // A second session merging in the same project: the run goes on, and the project's state counts again.
    const other = session();
    transitionSessionStatus(other.id, "completed", { skipReflection: true });
    patchSession(other.id, { integrationState: { status: "merging", attempts: 0, queuedAt: started(), updatedAt: started() } });
    expect(v2({ gated: true }).busy).toEqual(["integration_merging"]);
    patchSession(other.id, { integrationState: { status: "merged", attempts: 0, queuedAt: started(), updatedAt: started() } });
    expect(v2({ gated: true }).busy).toEqual([]);
    // A project merging with no session waiting (its push after the last merge) counts.
    patchSession(made.id, { integrationState: { status: "merged", attempts: 0, queuedAt: started(), updatedAt: started() } });
    expect(v2({ gated: true }).busy).toEqual(["integration_merging"]);
    // Another project's merge, while sessions wait here, counts.
    patchSession(made.id, { integrationState: { status: "queued", attempts: 0, queuedAt: started(), updatedAt: started() } });
    saveProjectIntegrationState("p-other", { status: "merging", mergedSessionIds: [], queuedSessionIds: [] });
    expect(v2({ gated: true }).busy).toEqual(["integration_merging"]);
  });

  it("does not wait for a finished-work check for a turn that ended after the app was asked to start nothing new", () => {
    const made = session();
    transitionSessionStatus(made.id, "executing");
    const quietSince = new Date(Date.now() - 1000).toISOString();
    noteAgentTurnEnded(made.id, { subtype: "success" });
    expect(v2().busy).toEqual(["finished_work_check"]);
    expect(v2({ quietSince }).busy).toEqual([]);
    // A turn that ended before the request may have a check running.
    expect(v2({ quietSince: new Date(Date.now() + 60_000).toISOString() }).busy).toEqual(["finished_work_check"]);
  });

  it("gives the start of the newest scheduled job run", async () => {
    registerJob({ key: "updater_state_v2_probe", scheduleKind: "cron", cronExpression: "* * * * *", isEnabled: () => true, run: async () => ({ status: "success" }) });
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      await runDueJobsOnce();
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await runDueJobsOnce();
      const ran = v2().schedulerRanAt;
      expect(ran).not.toBeNull();
      expect(Date.now() - Date.parse(ran!)).toBeLessThan(60_000);
    } finally {
      unregisterJob("updater_state_v2_probe");
    }
  });

  it("run as a program it prints one line in format 2, and refuses a quiet time without it", () => {
    const env = { ...process.env, RF_DB_PATH: resolveDatabasePath() } as NodeJS.ProcessEnv;
    const good = spawnSync(process.execPath, [script, "--project", PROJECT, "--since", started(), "--format", "2", "--quiet-since", started()], { env, encoding: "utf8", timeout: 20_000 });
    expect(good.status).toBe(0);
    expect(Object.keys(JSON.parse(good.stdout))).toEqual(["projectId", "deploy", "dataSchemaVersion", "busy", "schedulerRanAt"]);
    for (const extra of [["--quiet-since", started()], ["--format", "3"]]) {
      const bad = spawnSync(process.execPath, [script, "--project", PROJECT, "--since", started(), ...extra], { env, encoding: "utf8", timeout: 20_000 });
      expect(bad.status, extra.join(" ")).toBe(1);
      expect(bad.stdout).toBe("");
    }
  });
});
