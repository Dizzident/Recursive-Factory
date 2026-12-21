import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import { getSystemSettings, updateSystemSettings } from "@/lib/mock-db";
import { computeNextRunAt, getScheduledJobNextRun, listRegisteredJobKeys, reconcileMissedRun, registerJob, runDueJobsOnce, unregisterJob } from "@/lib/scheduler";

describe("scheduler", () => {
  it("computes next midnight run in configured timezone", () => {
    const now = new Date("2026-02-24T10:00:00.000Z");
    const next = computeNextRunAt({ schedule_kind: "daily_midnight" }, now, "UTC");
    expect(Date.parse(next)).toBeGreaterThan(now.getTime());
  });

  it("detects missed runs", () => {
    const now = new Date("2026-02-24T10:00:00.000Z");
    expect(reconcileMissedRun({ next_run_at: "2026-02-24T00:00:00.000Z" }, now)).toBe(true);
    expect(reconcileMissedRun({ next_run_at: "2026-02-25T00:00:00.000Z" }, now)).toBe(false);
  });

  it("runs due jobs once and records runs", async () => {
    let executed = 0;
    registerJob({
      key: "test_scheduler_job",
      scheduleKind: "daily_midnight",
      isEnabled: () => true,
      run: async () => {
        executed += 1;
        return { status: "success", output: "ok" };
      }
    });

    getDb()
      .prepare(
        `
        INSERT INTO scheduled_jobs (job_key, enabled, schedule_kind, timezone, next_run_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_key) DO UPDATE SET
          enabled = excluded.enabled,
          schedule_kind = excluded.schedule_kind,
          timezone = excluded.timezone,
          next_run_at = excluded.next_run_at,
          updated_at = excluded.updated_at
      `
      )
      .run(
        "test_scheduler_job",
        1,
        "daily_midnight",
        "UTC",
        new Date(Date.now() + 60_000).toISOString(),
        new Date().toISOString()
      );

    await runDueJobsOnce();
    const baselineCount = (
      getDb().prepare("SELECT COUNT(*) as count FROM job_runs WHERE job_key = ?").get("test_scheduler_job") as { count: number }
    ).count;

    getDb()
      .prepare("UPDATE scheduled_jobs SET next_run_at = ? WHERE job_key = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), "test_scheduler_job");
    await runDueJobsOnce();

    expect(executed).toBe(1);
    const rows = getDb().prepare("SELECT status FROM job_runs WHERE job_key = ?").all("test_scheduler_job") as Array<{ status: string }>;
    expect(rows.length).toBe(baselineCount + 1);
    expect(rows[0]?.status).toBe("success");
  });

  it("does not run jobs when scheduler is disabled", async () => {
    const settings = getSystemSettings();
    updateSystemSettings({
      defaultAiModel: settings.defaultAiModel,
      storagePath: settings.sourceCodeRoot,
      sourceCodeRoot: settings.sourceCodeRoot,
      runtimeDataRoot: settings.runtimeDataRoot,
      userHomeRoot: settings.userHomeRoot,
      schedulerTimezone: settings.schedulerTimezone,
      schedulerEnabled: false,
      claudeAutoUpdateEnabled: settings.claudeAutoUpdateEnabled,
      githubAppSettings: settings.githubAppSettings
    });

    registerJob({
      key: "test_scheduler_disabled_job",
      scheduleKind: "daily_midnight",
      isEnabled: () => true,
      run: async () => ({ status: "success", output: "ok" })
    });
    getDb()
      .prepare(
        `
        INSERT INTO scheduled_jobs (job_key, enabled, schedule_kind, timezone, next_run_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_key) DO UPDATE SET
          enabled = excluded.enabled,
          schedule_kind = excluded.schedule_kind,
          timezone = excluded.timezone,
          next_run_at = excluded.next_run_at,
          updated_at = excluded.updated_at
      `
      )
      .run(
        "test_scheduler_disabled_job",
        1,
        "daily_midnight",
        "UTC",
        new Date(Date.now() - 60_000).toISOString(),
        new Date().toISOString()
      );

    await runDueJobsOnce();
    const rows = getDb().prepare("SELECT status FROM job_runs WHERE job_key = ?").all("test_scheduler_disabled_job") as Array<{ status: string }>;
    expect(rows.length).toBe(0);
  });

  it("schedules next run at UTC midnight regardless of display timezone", async () => {
    const settings = getSystemSettings();
    updateSystemSettings({
      defaultAiModel: settings.defaultAiModel,
      storagePath: settings.sourceCodeRoot,
      sourceCodeRoot: settings.sourceCodeRoot,
      runtimeDataRoot: settings.runtimeDataRoot,
      userHomeRoot: settings.userHomeRoot,
      schedulerTimezone: "America/New_York",
      schedulerEnabled: true,
      claudeAutoUpdateEnabled: settings.claudeAutoUpdateEnabled,
      githubAppSettings: settings.githubAppSettings
    });

    registerJob({
      key: "test_scheduler_utc_anchor",
      scheduleKind: "daily_midnight",
      isEnabled: () => true,
      run: async () => ({ status: "success", output: "ok" })
    });

    await runDueJobsOnce();
    const row = getDb()
      .prepare("SELECT timezone, next_run_at FROM scheduled_jobs WHERE job_key = ?")
      .get("test_scheduler_utc_anchor") as { timezone: string; next_run_at: string | null };

    expect(row.timezone).toBe("America/New_York");
    expect(row.next_run_at).toMatch(/T00:00:00\.000Z$/);
  });
});

describe("cron jobs", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const cronJob = (key: string, cron: string, onRun: () => void) =>
    registerJob({
      key,
      scheduleKind: "cron",
      cronExpression: cron,
      isEnabled: () => true,
      run: async () => {
        onRun();
        return { status: "success", output: "ok" };
      }
    });

  it("computes cron next runs in UTC regardless of the display timezone", () => {
    const now = new Date("2026-12-21T06:30:00.000Z");
    expect(computeNextRunAt({ schedule_kind: "cron", cron_expression: "0 7 * * *" }, now, "America/New_York")).toBe("2026-12-21T07:00:00.000Z");
    expect(computeNextRunAt({ schedule_kind: "cron", cron_expression: "0 */6 * * *" }, now, "Asia/Tokyo")).toBe("2026-12-21T12:00:00.000Z");
    expect(() => computeNextRunAt({ schedule_kind: "cron" }, now, "UTC")).toThrow();
    expect(() => registerJob({ key: "bad", scheduleKind: "cron", isEnabled: () => true, run: async () => ({ status: "success" }) })).toThrow();
  });

  it("seeds the next run, fires when due and moves to the next future slot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T06:00:00.000Z"));
    let runs = 0;
    cronJob("cron_a", "0 7 * * *", () => (runs += 1));

    await runDueJobsOnce();
    expect(runs).toBe(0);
    expect(getScheduledJobNextRun("cron_a")).toBe("2026-12-21T07:00:00.000Z");
    const row = getDb().prepare("SELECT schedule_kind, cron_expression FROM scheduled_jobs WHERE job_key = ?").get("cron_a");
    expect(row).toEqual({ schedule_kind: "cron", cron_expression: "0 7 * * *" });

    vi.setSystemTime(new Date("2026-12-21T07:00:30.000Z"));
    await runDueJobsOnce();
    expect(runs).toBe(1);
    expect(getScheduledJobNextRun("cron_a")).toBe("2026-12-22T07:00:00.000Z");

    await runDueJobsOnce();
    expect(runs).toBe(1);
  });

  it("runs a missed schedule once after downtime, not once per missed slot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T06:00:00.000Z"));
    let runs = 0;
    cronJob("cron_missed", "0 */4 * * *", () => (runs += 1));
    await runDueJobsOnce();
    expect(getScheduledJobNextRun("cron_missed")).toBe("2026-12-21T08:00:00.000Z");

    // The app was down for two days: 12 slots were missed.
    vi.setSystemTime(new Date("2026-12-23T09:10:00.000Z"));
    await runDueJobsOnce();
    expect(runs).toBe(1);
    expect(getScheduledJobNextRun("cron_missed")).toBe("2026-12-23T12:00:00.000Z");
    await runDueJobsOnce();
    expect(runs).toBe(1);
  });

  it("recomputes the next run when the cron expression changes and forgets unregistered jobs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T06:00:00.000Z"));
    cronJob("cron_edit", "0 7 * * *", () => undefined);
    await runDueJobsOnce();
    expect(getScheduledJobNextRun("cron_edit")).toBe("2026-12-21T07:00:00.000Z");

    cronJob("cron_edit", "30 18 * * *", () => undefined);
    await runDueJobsOnce();
    expect(getScheduledJobNextRun("cron_edit")).toBe("2026-12-21T18:30:00.000Z");

    unregisterJob("cron_edit");
    expect(listRegisteredJobKeys()).not.toContain("cron_edit");
    expect(getScheduledJobNextRun("cron_edit")).toBeNull();
  });

  it("keeps daily_midnight jobs (the Claude auto-update job) working next to cron jobs", async () => {
    let midnight = 0;
    let cron = 0;
    registerJob({ key: "mid", scheduleKind: "daily_midnight", isEnabled: () => true, run: async () => { midnight += 1; return { status: "success" }; } });
    cronJob("cron_b", "* * * * *", () => (cron += 1));
    await runDueJobsOnce();
    getDb().prepare("UPDATE scheduled_jobs SET next_run_at = ?").run(new Date(Date.now() - 1000).toISOString());
    await runDueJobsOnce();
    expect(midnight).toBe(1);
    expect(cron).toBe(1);
  });
});
