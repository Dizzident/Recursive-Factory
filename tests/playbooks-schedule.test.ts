import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  // Scheduled runs must never start a real Claude process in tests.
  runClaudeOneShot: vi.fn(async () => ({ ok: true, text: JSON.stringify({ summary: "fine", health: "ok", findings: [] }), costUsd: 0.01 }))
}));

import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { getDb } from "@/lib/db/connection";
import { createPlaybookRun, listPlaybookRuns, updatePlaybookRun } from "@/lib/mock-db";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import { createPlaybookAndSchedule, deletePlaybookAndSchedule, togglePlaybookAndSchedule, updatePlaybookAndSchedule } from "@/lib/playbooks/service";
import { getScheduledJobNextRun, listRegisteredJobKeys, listScheduledJobStatuses, registerJob, runDueJobsOnce } from "@/lib/scheduler";
import { makePlaybook, playbookInput } from "./playbooks-helpers";

const jobs = () => listRegisteredJobKeys().filter((key) => key.startsWith("playbook:"));

const NEXT_RUN = "2000-01-01T07:00:00.000Z";

/** A row as an earlier process left it: stored, but with nothing registered for it. */
function storedRow(jobKey: string) {
  getDb()
    .prepare("INSERT INTO scheduled_jobs (job_key, enabled, schedule_kind, cron_expression, timezone, next_run_at, updated_at) VALUES (?, 1, 'cron', '0 7 * * *', 'UTC', ?, ?)")
    .run(jobKey, NEXT_RUN, NEXT_RUN);
}

const storedKeys = () => listScheduledJobStatuses().map((job) => job.jobKey);

describe("playbook scheduling", () => {
  it("removes a stored playbook row left over from before a restart and keeps its run history", () => {
    storedRow("playbook:gone");
    getDb().prepare("INSERT INTO job_runs (id, job_key, started_at, status) VALUES ('jr-1', 'playbook:gone', ?, 'success')").run(NEXT_RUN);
    expect(listRegisteredJobKeys()).toEqual([]);

    expect(syncPlaybookSchedules()).toEqual({ registered: 0, removed: 1 });
    expect(storedKeys()).toEqual([]);
    expect(getDb().prepare("SELECT id FROM job_runs WHERE job_key = 'playbook:gone'").all()).toEqual([{ id: "jr-1" }]);
    expect(syncPlaybookSchedules()).toEqual({ registered: 0, removed: 0 });
  });

  it("removes only unwanted playbook rows and counts a registered and stored job once", () => {
    const wanted = makePlaybook({ name: "Wanted", trigger: { kind: "cron", cron: "0 7 * * *" } });
    const off = makePlaybook({ name: "Off", enabled: false, trigger: { kind: "cron", cron: "0 8 * * *" } });
    const others = ["daily_backup", "playbooks_x", "xplaybook:y"];
    for (const key of [`playbook:${wanted.id}`, `playbook:${off.id}`, "playbook:both", ...others]) storedRow(key);
    registerJob({ key: "playbook:both", scheduleKind: "cron", cronExpression: "0 7 * * *", isEnabled: () => true, run: async () => ({ status: "success" }) });

    expect(syncPlaybookSchedules()).toEqual({ registered: 1, removed: 2 });
    expect(storedKeys().sort()).toEqual([`playbook:${wanted.id}`, ...others].sort());
    expect(getScheduledJobNextRun(`playbook:${wanted.id}`)).toBe(NEXT_RUN);
    expect(syncPlaybookSchedules()).toEqual({ registered: 1, removed: 0 });
  });

  it("registers one job per enabled cron playbook and keeps the scheduler in step with edits", async () => {
    const cron = createPlaybookAndSchedule(playbookInput({ name: "Cron", trigger: { kind: "cron", cron: "0 7 * * *" } }));
    const manual = createPlaybookAndSchedule(playbookInput({ name: "Manual" }));
    const disabled = createPlaybookAndSchedule(playbookInput({ name: "Disabled", enabled: false, trigger: { kind: "cron", cron: "0 8 * * *" } }));
    if (!cron.ok || !manual.ok || !disabled.ok) throw new Error("setup failed");

    expect(jobs()).toEqual([`playbook:${cron.value.id}`]);

    togglePlaybookAndSchedule(disabled.value.id, true);
    expect(jobs()).toHaveLength(2);
    togglePlaybookAndSchedule(cron.value.id, false);
    expect(jobs()).toEqual([`playbook:${disabled.value.id}`]);

    const { projectId: _p, ...asManual } = playbookInput({ name: "Disabled", trigger: { kind: "manual" } });
    updatePlaybookAndSchedule(disabled.value.id, asManual);
    expect(jobs()).toEqual([]);

    togglePlaybookAndSchedule(cron.value.id, true);
    expect(jobs()).toHaveLength(1);
    deletePlaybookAndSchedule(cron.value.id);
    expect(jobs()).toEqual([]);
    expect(syncPlaybookSchedules()).toEqual({ registered: 0, removed: 0 });
  });

  it("fires a due cron playbook once, queues a scheduled run and skips while a run is active", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-21T06:00:00.000Z"));
      const created = createPlaybookAndSchedule(playbookInput({ name: "Morning", promptTemplate: "x", trigger: { kind: "cron", cron: "0 7 * * *" } }));
      if (!created.ok) throw new Error("setup failed");
      const key = `playbook:${created.value.id}`;

      await runDueJobsOnce();
      expect(getScheduledJobNextRun(key)).toBe("2026-12-21T07:00:00.000Z");
      expect(listPlaybookRuns(created.value.id)).toHaveLength(0);

      // Pre-create an active run so the scheduled run is skipped without being an error.
      const active = createPlaybookRun({ playbookId: created.value.id, trigger: "manual" })!;
      vi.setSystemTime(new Date("2026-12-21T07:00:05.000Z"));
      await runDueJobsOnce();
      expect(listPlaybookRuns(created.value.id)).toHaveLength(1);
      expect(getScheduledJobNextRun(key)).toBe("2026-12-22T07:00:00.000Z");

      updatePlaybookRun(active.id, { status: "completed" });
      vi.setSystemTime(new Date("2026-12-22T07:00:05.000Z"));
      await runDueJobsOnce();
      const runs = listPlaybookRuns(created.value.id);
      expect(runs).toHaveLength(2);
      expect(runs[0].trigger).toBe("schedule");
      await waitForBackgroundJobsForTests();
      expect(runClaudeOneShot).toHaveBeenCalledTimes(1);
      expect(listPlaybookRuns(created.value.id)[0].status).toBe("completed");
    } finally {
      vi.useRealTimers();
    }
  });
});
