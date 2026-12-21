import { describe, expect, it, vi } from "vitest";

import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import {
  getPlaybookRun,
  listAttentionItems,
  listImprovementTasks,
  listPlaybookRuns
} from "@/lib/mock-db";
import { applyPlaybookReport, digestTitle } from "@/lib/playbooks/output";
import { buildPlaybookSystemPrompt, executePlaybookRun, renderPromptTemplate, startPlaybookRun, statusForFailure } from "@/lib/playbooks/runner";
import { PLAYBOOK_REPORT_SCHEMA, parsePlaybookReport } from "@/lib/playbooks/schema";
import type { PlaybookReport } from "@/lib/types";
import { makePlaybook } from "./playbooks-helpers";

const USAGE = { inputTokens: 100, outputTokens: 50, cacheCreationTokens: 10, cacheReadTokens: 20 };

const REPORT: PlaybookReport = {
  summary: "Two things need a look.",
  health: "degraded",
  findings: [
    { severity: "warning", title: "Errors rising", detail: "50 errors", recommendation: "Check the DB", kind: "attention" },
    { severity: "info", title: "Add retry to the push", detail: "pushes fail sometimes", recommendation: "Retry twice", kind: "improvement" },
    { severity: "info", title: "FYI", detail: "nothing", recommendation: "", kind: "info" }
  ]
};

function okResult(report: unknown = REPORT): ClaudeOneShotResult {
  return { ok: true, text: JSON.stringify(report), claudeSessionId: "claude-1", costUsd: 0.12, usage: USAGE };
}

describe("prompt rendering", () => {
  it("fills variables once and flags unknown ones", () => {
    const rendered = renderPromptTemplate("A {{ a }} B {{b}} C {{missing}}", { a: "{{b}}", b: "x" });
    expect(rendered).toBe("A {{b}} B x C (no data: missing is not provided to this playbook)");
  });

  it("combines the agent prompt and playbook instructions", () => {
    const prompt = buildPlaybookSystemPrompt("You are an engineer.", { instructions: "Watch the logs." });
    expect(prompt.indexOf("You are an engineer.")).toBeLessThan(prompt.indexOf("Watch the logs."));
    expect(prompt).toContain("structured report");
  });
});

describe("report parsing", () => {
  it("accepts a valid report and normalizes odd values", () => {
    const parsed = parsePlaybookReport(JSON.stringify({ summary: " ok ", health: "ok", findings: [{ title: "T", severity: "weird", kind: "weird" }, { title: "" }, null] }));
    expect(parsed).toEqual({ summary: "ok", health: "ok", findings: [{ severity: "info", title: "T", detail: "", recommendation: "", kind: "info" }] });
    expect(parsePlaybookReport(`Here: ${JSON.stringify(REPORT)} done`)?.findings).toHaveLength(3);
  });

  it("rejects unusable output", () => {
    for (const bad of ["", "nope", "[]", JSON.stringify({ summary: "x", health: "great", findings: [] }), JSON.stringify({ summary: "", health: "ok", findings: [] }), JSON.stringify({ summary: "x", health: "ok" })]) {
      expect(parsePlaybookReport(bad), bad).toBeUndefined();
    }
  });

  it("publishes the fixed schema", () => {
    expect(PLAYBOOK_REPORT_SCHEMA.required).toEqual(["summary", "health", "findings"]);
  });
});

describe("stop reason mapping", () => {
  it("maps budget, turn limit and timeout to run statuses", () => {
    expect(statusForFailure({ ok: false, code: "claude_error", reason: "", stopReason: "budget" })).toBe("stopped_budget");
    expect(statusForFailure({ ok: false, code: "claude_error", reason: "", stopReason: "turns" })).toBe("stopped_timeout");
    expect(statusForFailure({ ok: false, code: "timeout", reason: "" })).toBe("stopped_timeout");
    expect(statusForFailure({ ok: false, code: "process_error", reason: "" })).toBe("failed");
  });
});

describe("running a playbook", () => {
  it("runs with budget, model and effort, stores cost, tokens and report, and fills the inbox and improvement queue", async () => {
    const playbook = makePlaybook({ model: "haiku", effort: "low", budget: { maxBudgetUsd: 0.4, maxTurns: 7, timeoutMinutes: 3 }, requiresInput: true });
    const oneShot = vi.fn(async (_input: ClaudeOneShotInput) => okResult());

    expect(startPlaybookRun(playbook.id, { trigger: "manual", userId: "u-admin" }, { oneShot })).toEqual({ ok: false, reason: "input_required" });
    const started = startPlaybookRun(playbook.id, { trigger: "manual", userId: "u-admin", input: "  add dark mode " }, { oneShot });
    expect(started.ok).toBe(true);
    await waitForBackgroundJobsForTests();

    expect(oneShot).toHaveBeenCalledTimes(1);
    const call = oneShot.mock.calls[0][0];
    expect(call).toMatchObject({ projectId: "p-recursive-core", maxBudgetUsd: 0.4, maxTurns: 7, timeoutMs: 180_000, model: "haiku", effort: "low", usageSource: "playbook", jsonSchema: PLAYBOOK_REPORT_SCHEMA });
    expect(call.prompt).toContain("input add dark mode");
    expect(call.systemPrompt).toContain("Be brief.");

    const run = getPlaybookRun(started.ok ? started.run.id : "")!;
    expect(run).toMatchObject({ status: "completed", costUsd: 0.12, usage: USAGE, claudeSessionId: "claude-1", trigger: "manual", startedByUserId: "u-admin" });
    expect(run.report?.health).toBe("degraded");
    expect(run.startedAt && run.finishedAt).toBeTruthy();

    const items = listAttentionItems({ projectIds: ["p-recursive-core"] });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: "Errors rising", severity: "warning", sourceRunId: run.id, sourcePlaybookId: playbook.id, status: "open", link: `/playbooks/${playbook.id}?run=${run.id}` });
    const tasks = listImprovementTasks("queued").filter((task) => task.sourcePlaybookRunId === run.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].description).toBe("Add retry to the push");
  });

  it("does not run a playbook twice at once and runs again once finished", async () => {
    const playbook = makePlaybook({ promptTemplate: "x" });
    let release: (() => void) | undefined;
    const oneShot = vi.fn(
      () =>
        new Promise<ClaudeOneShotResult>((resolve) => {
          release = () => resolve(okResult({ summary: "fine", health: "ok", findings: [] }));
        })
    );
    expect(startPlaybookRun(playbook.id, { trigger: "manual" }, { oneShot }).ok).toBe(true);
    expect(startPlaybookRun(playbook.id, { trigger: "schedule" }, { oneShot })).toEqual({ ok: false, reason: "already_running" });
    await vi.waitFor(() => expect(release).toBeDefined());
    release!();
    await waitForBackgroundJobsForTests();
    expect(startPlaybookRun(playbook.id, { trigger: "manual" }, { oneShot: async () => okResult({ summary: "fine", health: "ok", findings: [] }) }).ok).toBe(true);
    await waitForBackgroundJobsForTests();
    expect(listPlaybookRuns(playbook.id)).toHaveLength(2);
    expect(startPlaybookRun("pb-missing", { trigger: "manual" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("marks budget stops, keeps the partial cost and raises an attention item", async () => {
    const playbook = makePlaybook({ promptTemplate: "x" });
    const oneShot = async (): Promise<ClaudeOneShotResult> => ({
      ok: false,
      code: "claude_error",
      reason: "Claude did not finish successfully: the run hit its spend limit (error_max_budget_usd)",
      stopReason: "budget",
      costUsd: 0.51,
      usage: USAGE,
      claudeSessionId: "claude-2"
    });
    const started = startPlaybookRun(playbook.id, { trigger: "schedule" }, { oneShot });
    await waitForBackgroundJobsForTests();
    const run = getPlaybookRun(started.ok ? started.run.id : "")!;
    expect(run).toMatchObject({ status: "stopped_budget", costUsd: 0.51, usage: USAGE, claudeSessionId: "claude-2" });
    expect(run.error).toContain("spend limit");
    expect(listAttentionItems()[0]).toMatchObject({ title: "Playbook run did not finish: Test playbook", status: "open", sourceRunId: run.id });
  });

  it("marks timeouts and turn limits as stopped_timeout and other failures as failed", async () => {
    const cases: Array<[ClaudeOneShotResult, string]> = [
      [{ ok: false, code: "timeout", reason: "Claude did not respond within 300 seconds.", stopReason: "timeout" }, "stopped_timeout"],
      [{ ok: false, code: "claude_error", reason: "turns", stopReason: "turns", costUsd: 0.2 }, "stopped_timeout"],
      [{ ok: false, code: "auth_unavailable", reason: "Claude login is missing." }, "failed"],
      [{ ok: true, text: "not a report" }, "failed"]
    ];
    for (const [result, expected] of cases) {
      const playbook = makePlaybook({ name: `pb ${expected} ${Math.random()}`, promptTemplate: "x" });
      const started = startPlaybookRun(playbook.id, { trigger: "manual" }, { oneShot: async () => result });
      await waitForBackgroundJobsForTests();
      expect(getPlaybookRun(started.ok ? started.run.id : "")?.status).toBe(expected);
    }
  });

  it("fails the run when the collectors or Claude crash, without throwing out of the queue", async () => {
    const playbook = makePlaybook({ promptTemplate: "x" });
    const started = startPlaybookRun(playbook.id, { trigger: "manual" }, {
      oneShot: async () => {
        throw new Error("boom with token=abc123secret");
      }
    });
    await waitForBackgroundJobsForTests();
    const run = getPlaybookRun(started.ok ? started.run.id : "")!;
    expect(run.status).toBe("failed");
    expect(run.error).toContain("boom");
    expect(run.error).not.toContain("abc123secret");
  });

  it("puts redacted collector output in the prompt and survives a failing collector", async () => {
    const playbook = makePlaybook({ collectors: ["app_logs", "costs"], promptTemplate: "LOGS: {{app_logs}}\nCOSTS: {{costs}}" });
    const oneShot = vi.fn(async (_input: ClaudeOneShotInput) => okResult({ summary: "fine", health: "ok", findings: [] }));
    startPlaybookRun(playbook.id, { trigger: "manual" }, {
      oneShot,
      collectors: {
        app_logs: () => "error: Authorization: Bearer abcdefghijklmnop1234 and password=hunter2hunter2",
        costs: () => {
          throw new Error("ledger unavailable");
        }
      }
    });
    await waitForBackgroundJobsForTests();
    const prompt = oneShot.mock.calls[0][0].prompt;
    expect(prompt).toContain("[REDACTED]");
    expect(prompt).not.toContain("abcdefghijklmnop1234");
    expect(prompt).not.toContain("hunter2hunter2");
    expect(prompt).toContain("the costs collector failed");
  });

  it("does nothing for a run whose playbook was deleted", async () => {
    await expect(executePlaybookRun("pr-missing")).resolves.toBeUndefined();
  });
});

describe("output mapping", () => {
  const now = new Date("2026-12-21T07:00:00Z");

  it("always yields one dated Daily digest for the orchestrator, using the agent's digest finding", () => {
    const playbook = makePlaybook({ category: "orchestrator", name: "Orchestrator" });
    const run = { id: "pr-1" } as never;
    const report: PlaybookReport = {
      summary: "all good",
      health: "ok",
      findings: [
        { severity: "info", title: "Daily digest", detail: "Everything is calm.", recommendation: "Approve it-501", kind: "attention" },
        { severity: "info", title: "Daily digest", detail: "duplicate", recommendation: "", kind: "attention" }
      ]
    };
    expect(applyPlaybookReport(playbook, run, report, now)).toEqual({ attentionItems: 1, improvementTasks: 0 });
    const items = listAttentionItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: digestTitle(now), detail: "Everything is calm.", recommendation: "Approve it-501" });
    expect(digestTitle(now)).toBe("Daily digest — 2026-12-21");
  });

  it("keeps the orchestrator's queue advice in the report instead of creating tasks about tasks", () => {
    const playbook = makePlaybook({ category: "orchestrator", name: "Orchestrator" });
    const report: PlaybookReport = {
      summary: "s",
      health: "ok",
      findings: [{ severity: "info", title: "Approve it-503 next", detail: "d", recommendation: "r", kind: "improvement" }]
    };
    expect(applyPlaybookReport(playbook, { id: "pr-9" } as never, report, now)).toEqual({ attentionItems: 1, improvementTasks: 0 });
  });

  it("generates a fallback digest when the orchestrator forgot one, and refreshes it for the same day", () => {
    const playbook = makePlaybook({ category: "orchestrator", name: "Orchestrator" });
    applyPlaybookReport(playbook, { id: "pr-1" } as never, { summary: "Looks rough", health: "failing", findings: [] }, now);
    applyPlaybookReport(playbook, { id: "pr-2" } as never, { summary: "Still rough", health: "failing", findings: [] }, now);
    const items = listAttentionItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ severity: "critical", sourceRunId: "pr-2" });
    expect(items[0].detail).toContain("Still rough");
  });

  it("does not create a digest for non-orchestrators and ignores info findings", () => {
    const playbook = makePlaybook();
    const applied = applyPlaybookReport(playbook, { id: "pr-1" } as never, { summary: "s", health: "ok", findings: [{ severity: "info", title: "FYI", detail: "", recommendation: "", kind: "info" }] }, now);
    expect(applied).toEqual({ attentionItems: 0, improvementTasks: 0 });
    expect(listAttentionItems()).toHaveLength(0);
  });

  it("does not duplicate improvement tasks that are already open", () => {
    const playbook = makePlaybook();
    const report: PlaybookReport = { summary: "s", health: "ok", findings: [{ severity: "info", title: "Add retry", detail: "d", recommendation: "r", kind: "improvement" }] };
    expect(applyPlaybookReport(playbook, { id: "pr-1" } as never, report, now).improvementTasks).toBe(1);
    expect(applyPlaybookReport(playbook, { id: "pr-2" } as never, report, now).improvementTasks).toBe(0);
  });

  it("raises a digest-style item when the orchestrator fails", async () => {
    const playbook = makePlaybook({ category: "orchestrator", name: "Orchestrator", promptTemplate: "x" });
    startPlaybookRun(playbook.id, { trigger: "schedule" }, { oneShot: async () => ({ ok: false, code: "process_error", reason: "claude missing" }) });
    await waitForBackgroundJobsForTests();
    const [item] = listAttentionItems();
    expect(item.title).toMatch(/^Daily digest — \d{4}-\d{2}-\d{2}$/);
    expect(item.detail).toContain("claude missing");
  });
});
