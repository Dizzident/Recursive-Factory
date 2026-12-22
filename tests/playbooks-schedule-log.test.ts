/** The level and fields of the "not started" line. Its own file: every dependency of the schedule module is faked. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { isSecretKey } from "@/lib/logging/redaction-patterns";

const state = vi.hoisted(() => ({ logged: [] as unknown[][], reason: "", run: undefined as undefined | (() => Promise<{ status: string }>) }));

vi.mock("@/lib/logging/logger", () => ({
  getLogger: (scope: string) => Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (...args: unknown[]) => void state.logged.push([scope, level, ...args])]))
}));
vi.mock("@/lib/mock-db", () => ({
  getPlaybook: () => ({ enabled: true }),
  listPlaybooks: () => [{ id: "pb-1", enabled: true, trigger: { kind: "cron", cron: "0 7 * * *" } }]
}));
vi.mock("@/lib/playbooks/runner", () => ({ startPlaybookRun: () => ({ ok: false, reason: state.reason }) }));
vi.mock("@/lib/scheduler", () => ({
  listRegisteredJobKeys: () => [],
  listScheduledJobStatuses: () => [],
  registerJob: (job: { run: () => Promise<{ status: string }> }) => void (state.run = job.run),
  unregisterJob: () => undefined
}));
vi.mock("@/lib/workflows/schedule", () => ({ playbooksScheduledByWorkflows: () => new Set() }));

beforeEach(() => {
  // The test setup has already loaded the real module; load it again with the fakes.
  vi.resetModules();
  state.logged.length = 0;
});

describe("a scheduled playbook run that does not start", () => {
  it.each([
    ["already_running", "info", "success"],
    ["not_found", "warn", "failed"],
    ["input_required", "warn", "failed"],
    ["project_missing", "warn", "failed"]
  ])("because %s is logged at %s", async (reason, level, status) => {
    state.reason = reason;
    const { syncPlaybookSchedules } = await import("@/lib/playbooks/schedule");
    syncPlaybookSchedules();
    expect((await state.run!()).status).toBe(status);
    const fields = { playbookId: "pb-1", reason };
    expect(state.logged).toEqual([["playbooks.schedule", level, "scheduled playbook run not started", fields]]);
    expect(Object.keys(fields).filter(isSecretKey)).toEqual([]);
  });
});
