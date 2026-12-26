import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import {
  APP_DIGEST_RECOMMENDATION,
  getPlaybookRun,
  listAttentionItems,
  listImprovementTasks,
  listPlaybookRuns
} from "@/lib/mock-db";
import { collectAppLogs } from "@/lib/playbooks/collectors/app-logs";
import { collectNpmAudit } from "@/lib/playbooks/collectors/security";
import { applyPlaybookReport, digestTitle } from "@/lib/playbooks/output";
import { buildPlaybookSystemPrompt, executePlaybookRun, renderPromptTemplate, startPlaybookRun, statusForFailure } from "@/lib/playbooks/runner";
import type { PlaybookRunnerDeps } from "@/lib/playbooks/runner";
import { PLAYBOOK_REPORT_SCHEMA, parsePlaybookReport, reportSchemaFor } from "@/lib/playbooks/schema";
import type { PlaybookReport } from "@/lib/types";
import { makePlaybook } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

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

  it("lets owners rate a finding high, reads a rating it does not know as high for them only, and marks another playbook's \"high\" for its notice only", () => {
    const parse = (severity: unknown, owner: boolean) => parsePlaybookReport(JSON.stringify({ summary: "s", health: "ok", findings: [{ title: "T", severity, kind: "improvement" }] }), { ownedPaths: [], owner })!.findings[0]!;
    // The severity is what it was before owners could say "high": it decides the task's priority.
    for (const severity of ["high", "High", " HIGH ", "weird", "low", "", undefined, null, 3]) {
      expect(parse(severity, true)).toMatchObject({ severity: String(severity).trim().toLowerCase() === "high" ? "warning" : "info", high: true });
      expect(parse(severity, false)).toMatchObject({ severity: "info" });
      expect(parse(severity, false).high).toBe(String(severity).trim().toLowerCase() === "high" ? true : undefined);
    }
    for (const severity of ["info", "warning", "critical"]) expect(parse(severity, true)).toEqual(parse(severity, false));
    for (const [severity, read] of [["medium", "warning"], ["Medium", "warning"], ["WARNING", "warning"], ["Info", "info"], ["Critical", "critical"]]) {
      expect(parse(severity, true)).toMatchObject({ severity: read });
      expect(parse(severity, true).high).toBeUndefined();
    }
    const levels = (owner: boolean) => reportSchemaFor({ collectors: [], owner }).properties.findings.items.properties.severity.enum;
    expect([levels(true), levels(false)]).toEqual([["critical", "high", "warning", "info"], ["info", "warning", "critical"]]);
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

  const turnLimit: ClaudeOneShotResult = {
    ok: false,
    code: "claude_error",
    reason: "Claude did not finish successfully: the run hit its turn limit (error_max_turns)",
    stopReason: "turns",
    costUsd: 0.21,
    numTurns: 8
  };

  async function runStopped(result: ClaudeOneShotResult, overrides: Parameters<typeof makePlaybook>[0] = {}, collectors: PlaybookRunnerDeps["collectors"] = {}) {
    const playbook = makePlaybook({ promptTemplate: "x", budget: { maxBudgetUsd: 0.4, maxTurns: 7, timeoutMinutes: 3 }, ...overrides });
    const started = startPlaybookRun(playbook.id, { trigger: "schedule" }, {
      oneShot: async () => result,
      collectors: {
        app_logs: () => "password=hunter2hunter2 collected-output-marker",
        costs: () => {
          throw new Error("token=abc123secret collector-error-marker");
        },
        ...collectors
      }
    });
    await waitForBackgroundJobsForTests();
    const run = getPlaybookRun(started.ok ? started.run.id : "")!;
    return { run, item: listAttentionItems().find((entry) => entry.sourceRunId === run.id)! };
  }

  it("records what a run stopped at its turn limit collected, on the run and on its warning", async () => {
    const { run, item } = await runStopped(turnLimit, { collectors: ["app_logs", "costs"] });
    expect(run).toMatchObject({ status: "stopped_timeout", turnsUsed: 8, costUsd: 0.21 });
    expect(run.report).toBeUndefined();
    for (const text of [run.error!, item.detail]) {
      expect(text).toContain("error_max_turns");
      expect(text).toContain("turns used: 8 of a limit of 7");
      expect(text).toContain("cost: $0.21");
      expect(text).toContain("Collectors that ran without error (data may still be incomplete): app_logs.");
      expect(text).toContain("Collectors that failed: costs.");
      expect(text).toContain("No report was written, so findings are unknown.");
      expect(text).not.toContain("There are no findings");
      for (const hidden of ["collected-output-marker", "collector-error-marker", "hunter2hunter2", "abc123secret"]) {
        expect(text).not.toContain(hidden);
      }
    }
    expect(item.recommendation).toContain("turn limit");
    expect(item.recommendation).toContain("person");
  });

  it("says unknown for turns and cost the CLI did not report, and none for an empty collector list", async () => {
    const { run } = await runStopped({ ...turnLimit, numTurns: undefined, costUsd: undefined });
    expect(run.error).toContain("turns used: unknown of a limit of 7");
    expect(run.error).toContain("cost: unknown");
    expect(run.error).toContain("Collectors that ran without error (data may still be incomplete): none.");
    expect(run.error).toContain("Collectors with no data: none.");
    expect(run.error).toContain("Collectors that failed: none.");
  });

  it("keeps the whole record within the error cap when the failure reason is long", async () => {
    const { run } = await runStopped({ ...turnLimit, reason: "very long reason ".repeat(300) }, { collectors: ["app_logs", "costs"] });
    expect(run.error!.length).toBeLessThanOrEqual(2000);
    expect(run.error).toContain("Collectors that failed: costs.");
    expect(run.error!.endsWith("No report was written, so findings are unknown.")).toBe(true);
  });

  it("adds no turn-limit record to budget or wall-clock timeout stops", async () => {
    const stops: ClaudeOneShotResult[] = [
      { ok: false, code: "claude_error", reason: "spend limit", stopReason: "budget" },
      { ok: false, code: "timeout", reason: "no answer in time", stopReason: "timeout" }
    ];
    for (const [index, result] of stops.entries()) {
      const { run, item } = await runStopped(result, { name: `stop ${index}`, collectors: ["app_logs"] });
      expect(run.error).toBe(result.ok ? "" : result.reason);
      expect(item.detail).toContain(`;> ${run.error}\n`);
    }
  });

  it("lists a collector that returned an unavailable note as having no data, not as having run", async () => {
    const root = makeTempDir("rf-turn-limit-audit-");
    writeFileSync(join(root, "package-lock.json"), "{}");
    const outcomes = [
      async () => ({ code: 1, stdout: "", stderr: "offline-marker" }),
      async (): Promise<never> => {
        throw new Error("offline-marker");
      }
    ];
    for (const [index, runCommand] of outcomes.entries()) {
      const playbook = makePlaybook({ name: `audit ${index}`, promptTemplate: "{{npm_audit}}", collectors: ["npm_audit", "costs"] });
      let prompt = "";
      const started = startPlaybookRun(playbook.id, { trigger: "manual" }, {
        oneShot: async (input) => {
          prompt = input.prompt;
          return turnLimit;
        },
        collectors: {
          npm_audit: (context) => collectNpmAudit({ ...context, repoRoot: root, runCommand }),
          costs: () => "spend"
        }
      });
      await waitForBackgroundJobsForTests();
      expect(prompt).toContain("Treat as unknown, not as clean.");
      const run = getPlaybookRun(started.ok ? started.run.id : "")!;
      expect(run.error).toContain("Collectors that ran without error (data may still be incomplete): costs.");
      expect(run.error).toContain("Collectors with no data: npm_audit.");
      expect(run.error).not.toContain("offline-marker");
    }
  });

  it("lists the log collector as having no data when no log file covers the window", async () => {
    const empty = makeTempDir("rf-turn-limit-logs-");
    const { run } = await runStopped(turnLimit, { collectors: ["app_logs"] }, { app_logs: (context) => collectAppLogs(context, empty) });
    expect(run.error).toContain("Collectors that ran without error (data may still be incomplete): none.");
    expect(run.error).toContain("Collectors with no data: app_logs.");
  });

  // No person has accepted telling a run its turn limit (a report on partial checks could be saved as completed).
  it("does not tell the run its turn limit", async () => {
    const prompts: string[] = [];
    for (const maxTurns of [3, 17]) {
      const playbook = makePlaybook({ name: `limit ${maxTurns}`, promptTemplate: "x", budget: { maxBudgetUsd: 0.4, maxTurns, timeoutMinutes: 3 } });
      startPlaybookRun(playbook.id, { trigger: "schedule" }, {
        oneShot: async (input) => {
          // The second run is also shown the notice the first one raised.
          prompts.push(`${input.systemPrompt}\n${input.prompt.split("\n\n## Open notices from your earlier reports")[0]}`);
          return okResult();
        }
      });
      await waitForBackgroundJobsForTests();
    }
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toBe(prompts[1]);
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
    expect(items[0]).toMatchObject({ title: digestTitle(now), recommendation: APP_DIGEST_RECOMMENDATION });
    // What the agent wrote, its advice too, stands marked below the app's own lines.
    expect(items[0]!.detail).toMatch(/^Only you can do these: nothing now\.[^;]*\nAn agent wrote what follows, [^\n]*\n;> Everything is calm\.\n;> \n;> Advice: Approve it-501\n;> \(end of quoted text\)$/);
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

describe("self-improvement loop in the runner", () => {
  const fine = { summary: "fine", health: "ok", findings: [] };

  it("records the version and turns of a run and sends the reviewer schema only to reviewers", async () => {
    const { updatePlaybook, listPlaybookVersions } = await import("@/lib/mock-db");
    const plain = makePlaybook({ promptTemplate: "x" });
    const reviewer = makePlaybook({ name: "Reviewer", promptTemplate: "{{playbook_review}}", collectors: ["playbook_review"] });
    const { id: _i, createdAt: _c, updatedAt: _u, templateKey: _t, projectId: _p, ...editable } = plain;
    updatePlaybook(plain.id, { ...editable, instructions: "v2" });
    const inputs: ClaudeOneShotInput[] = [];
    const oneShot = async (input: ClaudeOneShotInput): Promise<ClaudeOneShotResult> => {
      inputs.push(input);
      return { ...okResult(fine), numTurns: 4 } as ClaudeOneShotResult;
    };
    const a = startPlaybookRun(plain.id, { trigger: "manual" }, { oneShot });
    await waitForBackgroundJobsForTests();
    const b = startPlaybookRun(reviewer.id, { trigger: "schedule" }, { oneShot });
    await waitForBackgroundJobsForTests();
    expect(getPlaybookRun(a.ok ? a.run.id : "")).toMatchObject({ status: "completed", versionNumber: listPlaybookVersions(plain.id)[0].number, turnsUsed: 4 });
    expect(listPlaybookVersions(plain.id)[0].number).toBe(2);
    expect(getPlaybookRun(b.ok ? b.run.id : "")?.versionNumber).toBe(1);
    expect(Object.keys((inputs[0].jsonSchema as { properties: object }).properties)).not.toContain("proposals");
    expect(Object.keys((inputs[1].jsonSchema as { properties: object }).properties)).toEqual(expect.arrayContaining(["grades", "proposals"]));
  });

  it("includes the best good reference example only when enabled, capped and redacted", async () => {
    const { markReferenceExample, updatePlaybookRun, createPlaybookRun } = await import("@/lib/mock-db");
    const { setHumanGrade } = await import("@/lib/playbooks/grading");
    const { REFERENCE_EXAMPLE_MAX_CHARS } = await import("@/lib/playbooks/examples");
    const scores = { groundedness: 4, actionability: 4, signalToNoise: 4, completeness: 4, costEfficiency: 4 };
    const playbook = makePlaybook({ promptTemplate: "Do it. {{reference_example}}", includeReferenceExample: true });
    const finish = (summary: string, overall: number, kind: "good" | "bad") => {
      const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
      updatePlaybookRun(run.id, { status: "completed", report: { summary, health: "ok", findings: [] } });
      setHumanGrade(run.id, "u-admin", { scores, overall, justification: "j" });
      markReferenceExample({ runId: run.id, kind, note: "because", userId: "u-admin" });
    };
    finish("OK-MEDIUM password=hunter2", 3, "good");
    finish(`OK-BEST ${"x".repeat(5000)}`, 5, "good");
    finish("OK-BAD", 5, "bad");

    const prompts: string[] = [];
    const oneShot = async (input: ClaudeOneShotInput) => (prompts.push(input.prompt), okResult(fine));
    startPlaybookRun(playbook.id, { trigger: "manual" }, { oneShot });
    await waitForBackgroundJobsForTests();
    expect(prompts[0]).toContain("OK-BEST");
    expect(prompts[0]).not.toContain("OK-MEDIUM");
    expect(prompts[0]).not.toContain("OK-BAD");
    expect(prompts[0].length).toBeLessThan(REFERENCE_EXAMPLE_MAX_CHARS + 400);

    // appended as a section when the template has no placeholder; absent when the setting is off
    const { updatePlaybook } = await import("@/lib/mock-db");
    const { id: _i, createdAt: _c, updatedAt: _u, templateKey: _t, projectId: _p, ...editable } = (await import("@/lib/mock-db")).getPlaybook(playbook.id)!;
    updatePlaybook(playbook.id, { ...editable, promptTemplate: "Do it." });
    startPlaybookRun(playbook.id, { trigger: "manual" }, { oneShot });
    await waitForBackgroundJobsForTests();
    expect(prompts[1]).toContain("Sample of the expected output");
    updatePlaybook(playbook.id, { ...editable, promptTemplate: "Do it.", includeReferenceExample: false });
    startPlaybookRun(playbook.id, { trigger: "manual" }, { oneShot });
    await waitForBackgroundJobsForTests();
    expect(prompts[2]).toBe("Do it.");

    const redacted = (await import("@/lib/playbooks/examples")).referenceExampleText;
    const secret = makePlaybook({ name: "Secret" });
    const run = createPlaybookRun({ playbookId: secret.id, trigger: "manual" })!;
    updatePlaybookRun(run.id, { status: "completed", report: { summary: "password=hunter2", health: "ok", findings: [] } });
    markReferenceExample({ runId: run.id, kind: "good", note: "n", userId: "u-admin" });
    expect(redacted(secret.id)).not.toContain("hunter2");
  });

  it("queues a review once a playbook fails twice in a row", async () => {
    const reviewer = makePlaybook({ name: "Reviewer", category: "meta", collectors: ["playbook_review"], promptTemplate: "{{playbook_review}}" });
    const target = makePlaybook({ name: "Flaky", promptTemplate: "x" });
    const fail = async (): Promise<ClaudeOneShotResult> => ({ ok: false, code: "claude_error", reason: "boom" });
    // The queued review uses a fake Claude, so this test never launches a real reviewer run.
    const reviewerOneShot = vi.fn(async (_input: ClaudeOneShotInput) => okResult({ summary: "fine", health: "ok", findings: [] }));
    const startReview = vi.fn((id: string, options: { trigger: "event"; input: string }) => startPlaybookRun(id, options, { oneShot: reviewerOneShot }));
    startPlaybookRun(target.id, { trigger: "manual" }, { oneShot: fail, startReview });
    await waitForBackgroundJobsForTests();
    expect(startReview).not.toHaveBeenCalled();
    expect(listPlaybookRuns(reviewer.id)).toHaveLength(0);
    startPlaybookRun(target.id, { trigger: "manual" }, { oneShot: fail, startReview });
    await waitForBackgroundJobsForTests();
    expect(startReview).toHaveBeenCalledTimes(1);
    expect(startReview).toHaveBeenCalledWith(reviewer.id, { trigger: "event", input: expect.stringContaining(target.id) });
    const queued = listPlaybookRuns(reviewer.id);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ trigger: "event" });
    expect(queued[0].input).toContain(target.id);
    await waitForBackgroundJobsForTests();
    expect(reviewerOneShot).toHaveBeenCalledTimes(1);
    expect(getPlaybookRun(queued[0].id)?.status).toBe("completed");
  });
});
