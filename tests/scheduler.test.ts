import { describe, expect, it } from "vitest";

import { getDb } from "@/lib/db/connection";
import { getSystemSettings, updateSystemSettings } from "@/lib/mock-db";
import { computeNextRunAt, reconcileMissedRun, registerJob, runDueJobsOnce } from "@/lib/scheduler";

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
