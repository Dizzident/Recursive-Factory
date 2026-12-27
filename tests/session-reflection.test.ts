import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import { FULL_STACK_INSTRUCTIONS, SECURITY_INSTRUCTIONS } from "@/lib/developer-profile";
import * as backgroundJobs from "@/lib/claude/background-jobs";
import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import {
  buildReflectionPrompt,
  DEFAULT_REFLECTION_MAX_BUDGET_USD,
  formatReflectionText,
  parseReflectionResponse,
  recoverPendingReflections,
  REFLECTION_SCHEMA,
  reflectionBacklogLimit,
  reflectionMaxBudgetUsd,
  runSessionReflection,
  scheduleSessionReflection,
  sessionSummary,
  SUMMARY_LIMITS
} from "@/lib/claude/session-reflection";
import {
  createSession,
  getSessionById,
  getSystemSettings,
  listImprovementTasks,
  recordClaudeUsage,
  setSessionPlan,
  transitionSessionStatus,
  updateSessionClaudeRuntime,
  updateSessionReflectionStatus
} from "@/lib/mock-db";
import { integrationWorktreePath } from "@/lib/integration-state";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { startRun } from "@/lib/workflows/engine";
import { builtinDefinition } from "@/lib/workflows/store";
import { CHANGE_DELIVERY } from "@/lib/workflows/templates";
import { postMessage } from "@/lib/workflows/thread";
import { makePassableTempDir, makeTempDir } from "./temp";

const reflectionJson = {
  wentWell: ["Plan matched the code layout"],
  didNotGoWell: ["Tests were slow to locate"],
  improvements: [
    { type: "scaffolding_update", description: "Tell the agent where tests live", proposedChange: "Add test paths to the prompt" },
    { type: "application_update", description: "Show test output in the runner", proposedChange: "Stream test logs" },
    { type: "something_else", description: "Unknown types default to application updates" }
  ]
};

function endedSession(status: "completed" | "failed" = "completed") {
  const session = createSession({
    projectId: "p-recursive-core",
    userId: "u-admin",
    initialPrompt: "Add caching"
  });
  setSessionPlan(session.id, "Steps:\n1. Add cache");
  transitionSessionStatus(session.id, status, status === "failed" ? { errorSummary: "Build broke" } : undefined);
  return session.id;
}

function runnerReturning(result: ClaudeOneShotResult) {
  return vi.fn(async (_input: ClaudeOneShotInput) => result);
}

describe("buildReflectionPrompt", () => {
  it("asks the spec's reflection questions about a quoted summary of the session", () => {
    const prompt = buildReflectionPrompt({ status: "failed", initialPrompt: "Add caching", plan: "1. Do it\nFailure: Build broke" });
    expect(prompt).toContain("What went well? What didn't? What would you improve?");
    expect(prompt).toContain("FAILED");
    expect(prompt).toContain("## Original request\n;> Add caching");
    expect(prompt).toContain("## Plan\n;> 1. Do it");
    expect(prompt).toContain("## Recorded failure\n;> Build broke");
  });

  it("has no section for what was not recorded", () => {
    const prompt = buildReflectionPrompt({ status: "completed", initialPrompt: "Add caching", plan: "1. Do it" });
    expect(prompt).not.toContain("## Recorded failure");
    expect(prompt).not.toContain("## The agent's last message");
  });

  it("stays bounded however long the session's records are, and says what was cut", () => {
    const long = "word ".repeat(200_000);
    const session = { status: "failed" as const, initialPrompt: long, plan: `${long}\nFailure: ${long}`, agentTurn: { state: "idle" as const, replyText: long, updatedAt: "" } };
    const limits = Object.values(SUMMARY_LIMITS).reduce((sum, limit) => sum + limit, 0);
    expect(limits).toBeLessThanOrEqual(30_000);
    expect(sessionSummary(session).length).toBeLessThan(limits + 1_000);
    expect(buildReflectionPrompt(session, Array.from({ length: 500 }, () => ({ description: long }))).length).toBeLessThan(limits + 15_000);
    expect(sessionSummary(session)).toContain("[original request truncated:");
  });

  it("hides a secret that the cut would have split", () => {
    const secret = "ghp_PLANTEDTOKEN0123456789abcdefghij";
    const session = { status: "completed" as const, initialPrompt: `${"x".repeat(SUMMARY_LIMITS.request - 12)} ${secret}`, plan: "1. Do it" };
    expect(sessionSummary(session)).not.toContain("ghp_");
  });

  it("asks to check rf/integration for an existing fix before listing an application improvement", () => {
    const session = { status: "completed" as const, initialPrompt: "Add caching", plan: "1. Do it" };
    const prompt = buildReflectionPrompt(session, [], "/srv/code/p-x/integration");
    expect(prompt).toContain("Before listing an application improvement, check the current rf/integration code in `/srv/code/p-x/integration` with Read, Grep and Glob for an existing fix");
    expect(prompt).toContain("Leave the item out if it is already fixed there.");
    expect(prompt).toContain('say "could not be checked against rf/integration" in its proposedChange');

    const without = buildReflectionPrompt(session);
    expect(without).toContain("You are not given a rf/integration checkout");
    expect(without).toContain('say "could not be checked against rf/integration" in its proposedChange');
    expect(without).not.toContain("with Read, Grep and Glob");
  });
});

describe("parseReflectionResponse", () => {
  it("parses improvements and defaults unknown types to application updates", () => {
    const reflection = parseReflectionResponse("```json\n" + JSON.stringify(reflectionJson) + "\n```");
    expect(reflection?.improvements.map((improvement) => improvement.type)).toEqual([
      "scaffolding_update",
      "application_update",
      "application_update"
    ]);
    expect(reflection?.improvements[2].proposedChange).toBe("Unknown types default to application updates");
  });

  it("rejects empty or non-JSON responses", () => {
    expect(parseReflectionResponse("I think it went fine.")).toBeUndefined();
    expect(parseReflectionResponse(JSON.stringify({ wentWell: [], didNotGoWell: [], improvements: [] }))).toBeUndefined();
  });

  it("formats readable reflection text", () => {
    const text = formatReflectionText(parseReflectionResponse(JSON.stringify(reflectionJson))!);
    expect(text).toContain("What went well:\n- Plan matched the code layout");
    expect(text).toContain("[instructions] Tell the agent where tests live");
  });
});

describe("runSessionReflection", () => {
  it("stores the reflection and queues one improvement task per improvement", async () => {
    const sessionId = endedSession();
    const before = listImprovementTasks("all").length;
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });

    await runSessionReflection(sessionId, runner);

    const session = getSessionById(sessionId);
    expect(session).toMatchObject({ reflectionStatus: "completed" });
    expect(session?.reflectionData).toContain("What went well:");
    const tasks = listImprovementTasks("all").filter((task) => task.sourceSessionId === sessionId);
    expect(listImprovementTasks("all")).toHaveLength(before + 3);
    expect(tasks.find((task) => task.type === "scaffolding_update")?.targetAgentId).toBeUndefined();
    expect((runner.mock.calls[0] as unknown as [{ systemPrompt?: string }])[0].systemPrompt).toBe(FULL_STACK_INSTRUCTIONS);
    expect(tasks.find((task) => task.type === "application_update")?.targetAgentId).toBeUndefined();
    expect(new Set(tasks.map((task) => task.id)).size).toBe(3);
  });

  it("gives a session that stored a-security the security sentence", async () => {
    const sessionId = endedSession();
    const stored = { ...getSessionById(sessionId)!, agentId: "a-security" };
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'session' AND id = ?").run(JSON.stringify(stored), sessionId);
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });

    await runSessionReflection(sessionId, runner);

    expect(runner.mock.calls[0]![0].systemPrompt).toBe(SECURITY_INSTRUCTIONS);
  });

  it("starts a new conversation with the summary, never a fork of the session's own, on the same model and cap", async () => {
    const sessionId = endedSession();
    updateSessionClaudeRuntime({ sessionId, claudeSessionId: "claude-exec-1" });
    const { run } = startRun({
      definition: builtinDefinition("p-recursive-core", CHANGE_DELIVERY)!,
      trigger: { kind: "manual", key: `session:${sessionId}:1` },
      title: "Add caching",
      subject: { sessionId }
    });
    postMessage(run, { stepId: "checks", role: "app", kind: "handback", summary: "The tests failed twice." });
    updateSessionReflectionStatus(sessionId, "pending", undefined, { requestedByPerson: true });
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });

    await runSessionReflection(sessionId, runner);

    const input = runner.mock.calls[0]![0];
    expect(input).toMatchObject({ projectId: "p-recursive-core", jsonSchema: REFLECTION_SCHEMA, model: "sonnet", maxBudgetUsd: DEFAULT_REFLECTION_MAX_BUDGET_USD, maxTurns: 10 });
    expect(JSON.stringify(input)).not.toContain("claude-exec-1");
    expect(input.effort).toBeUndefined();
    expect(input.prompt).toContain("## Original request\n;> Add caching");
    expect(input.prompt).toContain("The tests failed twice.");
  });

  it("shortens an over-long message instead of losing it and everything before it", () => {
    const sessionId = endedSession("failed");
    const { run } = startRun({ definition: builtinDefinition("p-recursive-core", CHANGE_DELIVERY)!, trigger: { kind: "manual", key: `session:${sessionId}:long` }, title: "Add caching", subject: { sessionId } });
    postMessage(run, { stepId: "plan_review", role: "Architect", kind: "step", summary: "OLDER-MARKER: the plan touched the cache layer twice." });
    for (const name of ["FIRST-MARKER", "SECOND-MARKER"]) {
      postMessage(run, { stepId: "owner_review", role: "Security", kind: "step", verdict: "changes_requested", summary: name, reasons: Array.from({ length: 7 }, (_, index) => `Reason ${index}: ${"detail ".repeat(280)}`) } as never);
    }
    const summary = sessionSummary({ ...getSessionById(sessionId)!, id: sessionId });
    for (const marker of ["OLDER-MARKER", "FIRST-MARKER", "SECOND-MARKER", "Reason 0"]) expect(summary).toContain(marker);
    expect(summary).toMatch(/more characters omitted|truncated/);
    expect(summary.length).toBeLessThan(SUMMARY_LIMITS.delivery + 3_000);
  });

  it("bounds a long delivery record", async () => {
    const sessionId = endedSession();
    const { run } = startRun({
      definition: builtinDefinition("p-recursive-core", CHANGE_DELIVERY)!,
      trigger: { kind: "manual", key: `session:${sessionId}:1` },
      title: "Add caching",
      subject: { sessionId }
    });
    for (let index = 0; index < 60; index += 1) postMessage(run, { stepId: "develop", role: "developer (x)", kind: "step", summary: `turn ${index} ${"word ".repeat(300)}` });
    const summary = sessionSummary(getSessionById(sessionId)!);
    expect(summary).toContain("turn 59");
    expect(summary).not.toContain("turn 0 ");
    expect(summary.length).toBeLessThan(SUMMARY_LIMITS.delivery + 3_000);
  });

  it("gives a checkout of the rf/integration commit, never the folder where merges are tried", async () => {
    const sessionId = endedSession();
    // Its own code root: other test files create checkouts under the shared one at the same time.
    const codeRoot = makePassableTempDir("rf-code-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
    try {
      expect(getSystemSettings().sourceCodeRoot).toBe(codeRoot);
      const project = join(codeRoot, "p-recursive-core");
      const repo = join(project, "repo");
      const trial = integrationWorktreePath(codeRoot, "p-recursive-core");
      mkdirSync(repo, { recursive: true });
      const identity = ensureProjectUnixIdentity("p-recursive-core");
      const asRoot = process.getuid?.() === 0;
      // As root the app runs git as the project's user, so the fixtures belong to that user.
      const git = (...args: string[]) => {
        if (asRoot) execFileSync("chown", ["-R", "-h", `${identity.uid}:${identity.gid}`, project]);
        const as = asRoot ? { uid: identity.uid, gid: identity.gid, env: { ...process.env, HOME: identity.homeDir } } : {};
        return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd: repo, encoding: "utf8", stdio: "pipe", ...as }).trim();
      };
      writeDefaultGitIdentity(identity);
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "fix.txt"), "checked\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      mkdirSync(trial, { recursive: true });
      writeFileSync(join(trial, "fix.txt"), "unchecked\n");

      const seen: Array<{ prompt: string; content?: string; readDirs?: string[] }> = [];
      const runner = vi.fn(async (input: ClaudeOneShotInput) => {
        const path = /code in `([^`]+)`/.exec(input.prompt)?.[1];
        seen.push({ prompt: input.prompt, readDirs: input.readDirs, content: path ? readFileSync(join(path, "fix.txt"), "utf8") : undefined });
        return { ok: true as const, text: JSON.stringify(reflectionJson), costUsd: 0.01 };
      });
      const reflect = async () => {
        updateSessionReflectionStatus(sessionId, "pending");
        git("status");
        await runSessionReflection(sessionId, runner, { gitMode: "real" });
      };

      // No rf/integration yet: no checkout at all.
      await reflect();
      expect(seen[0]!.prompt).toContain("You are not given a rf/integration checkout");
      expect(seen[0]!.prompt).not.toContain(trial);

      git("branch", "rf/integration");
      await reflect();
      const commit = git("rev-parse", "rf/integration");
      const checkout = join(project, "plan-checkouts", commit.slice(0, 12));
      expect(seen[1]!.prompt).toContain(`\`${checkout}\``);
      expect(seen[1]!.prompt).not.toContain(`\`${trial}\``);
      expect(seen[1]!.content).toBe("checked\n");

      // The checkout cannot be made: the reflection runs without one, and is not sent to the trial folder.
      git("worktree", "remove", "--force", checkout);
      rmSync(join(project, "plan-checkouts"), { recursive: true, force: true });
      writeFileSync(join(project, "plan-checkouts"), "in the way\n");
      await reflect();
      expect(seen[2]!.prompt).toContain("You are not given a rf/integration checkout");
      expect(seen[2]!.prompt).not.toContain(trial);
      expect(getSessionById(sessionId)!.reflectionStatus).toBe("completed");
      // Claude can read only the folders the call names: without this it could not look into the checkout it is told of.
      expect(seen.map((call) => call.readDirs)).toEqual([undefined, [checkout], undefined]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("records failures so the UI can offer a retry", async () => {
    const sessionId = endedSession("failed");
    await runSessionReflection(sessionId, runnerReturning({ ok: false, code: "auth_unavailable", reason: "Not signed in" }));
    expect(getSessionById(sessionId)).toMatchObject({ reflectionStatus: "failed", reflectionError: "Not signed in" });

    updateSessionReflectionStatus(sessionId, "pending");
    await runSessionReflection(sessionId, runnerReturning({ ok: true, text: "no json here" }));
    expect(getSessionById(sessionId)?.reflectionError).toContain("expected format");
  });

  it("reflects once when the session is handed back and completed again", async () => {
    const sessionId = endedSession();
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });
    await runSessionReflection(sessionId, runner);
    const first = getSessionById(sessionId)!.reflectionData;

    transitionSessionStatus(sessionId, "executing");
    transitionSessionStatus(sessionId, "completed");
    await runSessionReflection(sessionId, runner);

    expect(runner).toHaveBeenCalledTimes(1);
    expect(getSessionById(sessionId)).toMatchObject({ reflectionStatus: "completed", reflectionData: first });
  });

  it("reflects once when the session ends again during a run", async () => {
    const sessionId = endedSession();
    const runner = vi.fn(async () => {
      transitionSessionStatus(sessionId, "executing");
      transitionSessionStatus(sessionId, "completed");
      return { ok: true as const, text: JSON.stringify(reflectionJson) };
    });

    await runSessionReflection(sessionId, runner);

    expect(runner).toHaveBeenCalledTimes(1);
    expect(getSessionById(sessionId)?.reflectionStatus).toBe("completed");
  });

  it("does not reflect again after a failure, a resume and a completion, until a person retries", async () => {
    const sessionId = endedSession("failed");
    await runSessionReflection(sessionId, runnerReturning({ ok: false, code: "claude_error", stopReason: "budget", reason: "spend limit" }));
    transitionSessionStatus(sessionId, "executing");
    transitionSessionStatus(sessionId, "completed");
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });
    await runSessionReflection(sessionId, runner);

    expect(runner).not.toHaveBeenCalled();
    expect(getSessionById(sessionId)).toMatchObject({ reflectionStatus: "failed", reflectionError: "spend limit" });

    updateSessionReflectionStatus(sessionId, "pending"); // what the Retry button does
    await runSessionReflection(sessionId, runner);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("uses the cheaper model and a spend cap, both configurable", async () => {
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });
    await runSessionReflection(endedSession(), runner);
    expect(runner.mock.calls[0]![0]).toMatchObject({ model: "sonnet", maxBudgetUsd: 0.5 });

    vi.stubEnv("RF_REFLECTION_MODEL", "haiku");
    vi.stubEnv("RF_REFLECTION_MAX_BUDGET_USD", "1.25");
    try {
      await runSessionReflection(endedSession(), runner);
      expect(runner.mock.calls[1]![0]).toMatchObject({ model: "haiku", maxBudgetUsd: 1.25 });
    } finally {
      vi.unstubAllEnvs();
    }
    for (const value of ["0", "-1", "none", ""]) {
      expect(reflectionMaxBudgetUsd({ RF_REFLECTION_MAX_BUDGET_USD: value } as unknown as NodeJS.ProcessEnv)).toBe(0.5);
    }
  });

  it("records the model of a successful, a failed and a timed-out run, and keeps it through later status changes", async () => {
    vi.stubEnv("RF_REFLECTION_MODEL", "haiku");
    try {
      const succeeded = endedSession();
      await runSessionReflection(succeeded, runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) }));
      expect(getSessionById(succeeded)!.reflectionRuns).toEqual([{ model: "haiku", startedAt: expect.any(String) }]);
      transitionSessionStatus(succeeded, "executing");
      transitionSessionStatus(succeeded, "completed");
      expect(getSessionById(succeeded)!.reflectionRuns).toHaveLength(1);

      for (const failure of [
        { ok: false, code: "claude_error", reason: "spend limit" },
        { ok: false, code: "timeout", stopReason: "timeout", reason: "too slow" },
        { ok: true, text: "no json here" }
      ] satisfies ClaudeOneShotResult[]) {
        const sessionId = endedSession();
        await runSessionReflection(sessionId, runnerReturning(failure));
        expect(getSessionById(sessionId)!.reflectionRuns).toEqual([{ model: "haiku", startedAt: expect.any(String), failed: true }]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the earlier failed run when a person retries, whether the retry succeeds or fails", async () => {
    const sessionId = endedSession();
    await runSessionReflection(sessionId, runnerReturning({ ok: false, code: "timeout", reason: "too slow" }));
    const first = getSessionById(sessionId)!.reflectionRuns![0]!;

    updateSessionReflectionStatus(sessionId, "pending", undefined, { requestedByPerson: true });
    await runSessionReflection(sessionId, runnerReturning({ ok: false, code: "claude_error", reason: "again" }));
    vi.stubEnv("RF_REFLECTION_MODEL", "haiku");
    try {
      updateSessionReflectionStatus(sessionId, "pending", undefined, { requestedByPerson: true });
      await runSessionReflection(sessionId, runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) }));
    } finally {
      vi.unstubAllEnvs();
    }

    expect(getSessionById(sessionId)!.reflectionRuns).toEqual([
      first,
      { model: "sonnet", startedAt: expect.any(String), failed: true },
      { model: "haiku", startedAt: expect.any(String) }
    ]);
  });

  it("keeps a failure from before runs were recorded when it is retried", async () => {
    const sessionId = endedSession();
    updateSessionReflectionStatus(sessionId, "failed", "old failure");
    const failedAt = getSessionById(sessionId)!.updatedAt;
    updateSessionReflectionStatus(sessionId, "pending", undefined, { requestedByPerson: true });
    await runSessionReflection(sessionId, runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) }));

    expect(getSessionById(sessionId)!.reflectionRuns).toEqual([
      { startedAt: failedAt, failed: true },
      { model: "sonnet", startedAt: expect.any(String) }
    ]);
  });

  it("records no run for a skipped reflection, and sonnet for an empty model setting", async () => {
    const skipped = endedSession();
    recordClaudeUsage({ projectId: "p-recursive-core", source: "session", costUsd: 0.1, refId: skipped });
    await runSessionReflection(skipped, runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) }));
    expect(getSessionById(skipped)!.reflectionStatus).toBe("skipped");
    expect(getSessionById(skipped)!.reflectionRuns).toBeUndefined();

    vi.stubEnv("RF_REFLECTION_MODEL", "  ");
    try {
      const sessionId = endedSession();
      await runSessionReflection(sessionId, runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) }));
      expect(getSessionById(sessionId)!.reflectionRuns![0]!.model).toBe("sonnet");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("skips a completed session with little recorded work, and no other", async () => {
    const run = async (status: "completed" | "failed", costUsd?: number) => {
      const sessionId = endedSession(status);
      if (costUsd !== undefined) {
        recordClaudeUsage({ projectId: "p-recursive-core", source: "session", costUsd, refId: sessionId });
        recordClaudeUsage({ projectId: "p-recursive-core", source: "plan", costUsd: 5, refId: sessionId });
      }
      const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });
      await runSessionReflection(sessionId, runner);
      return { ran: runner.mock.calls.length === 1, session: getSessionById(sessionId)! };
    };

    const trivial = await run("completed", 0.24);
    expect(trivial.ran).toBe(false);
    expect(trivial.session.reflectionStatus).toBe("skipped");
    expect(trivial.session.reflectionError).toContain("under $0.25");
    expect((await run("completed", 0.25)).ran).toBe(true);
    expect((await run("failed", 0.01)).ran).toBe(true);
    expect((await run("completed")).ran).toBe(true);
  });

  it("still reflects when a skipped session is resumed and then fails", async () => {
    const sessionId = endedSession();
    recordClaudeUsage({ projectId: "p-recursive-core", source: "session", costUsd: 0.1, refId: sessionId });
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });
    await runSessionReflection(sessionId, runner);
    transitionSessionStatus(sessionId, "executing");
    transitionSessionStatus(sessionId, "failed", { errorSummary: "Broke" });
    await runSessionReflection(sessionId, runner);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("after a restart queues pending reflections and marks interrupted ones failed", async () => {
    const pending = endedSession();
    const interrupted = endedSession();
    updateSessionReflectionStatus(interrupted, "running", undefined, { model: "sonnet" });
    vi.spyOn(backgroundJobs, "processBootTimeIso").mockReturnValue("2999-01-01T00:00:00.000Z");
    const enqueue = vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockReturnValue(true);
    try {
      expect(recoverPendingReflections()).toBeGreaterThanOrEqual(1);
      const keys = enqueue.mock.calls.map((call) => call[0]);
      expect(keys).toContain(`reflection:${pending}`);
      expect(keys).not.toContain(`reflection:${interrupted}`);
      expect(getSessionById(interrupted)).toMatchObject({ reflectionStatus: "failed", reflectionError: expect.stringContaining("interrupted") });
      expect(getSessionById(interrupted)!.reflectionRuns).toEqual([{ model: "sonnet", startedAt: expect.any(String), failed: true }]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("runs through the background queue and deduplicates per session", async () => {
    const sessionId = endedSession();
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });

    expect(scheduleSessionReflection(sessionId, runner)).toBe(true);
    expect(scheduleSessionReflection(sessionId, runner)).toBe(false);
    await waitForBackgroundJobsForTests();

    expect(runner).toHaveBeenCalledTimes(1);
    expect(getSessionById(sessionId)?.reflectionStatus).toBe("completed");
  });
});

describe("reflection while the backlog is large", () => {
  const fine = () => runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });
  const number = (sessionId: string) => Number(/(\d+)$/.exec(sessionId)![1]);

  function endedWithParity(parity: "odd" | "even", status: "completed" | "failed" = "completed") {
    let sessionId = endedSession(status);
    if (number(sessionId) % 2 !== (parity === "odd" ? 1 : 0)) {
      sessionId = endedSession(status);
    }
    return sessionId;
  }

  /** Sets the limit to the number of open tasks plus `room`, so 0 is "at the limit". */
  function limitAt(room: number) {
    const open = listImprovementTasks("all").filter((task) => task.status === "queued" || task.status === "testing").length;
    expect(open).toBeGreaterThan(0);
    vi.stubEnv("RF_REFLECTION_BACKLOG_LIMIT", String(open + room));
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is 20 unless the environment holds a positive number", () => {
    expect(reflectionBacklogLimit({} as NodeJS.ProcessEnv)).toBe(20);
    for (const value of ["", "0", "-3", "many"]) {
      expect(reflectionBacklogLimit({ RF_REFLECTION_BACKLOG_LIMIT: value } as unknown as NodeJS.ProcessEnv)).toBe(20);
    }
    expect(reflectionBacklogLimit({ RF_REFLECTION_BACKLOG_LIMIT: "5" } as unknown as NodeJS.ProcessEnv)).toBe(5);
  });

  it("skips a completed odd-numbered session at the limit, with a reason", async () => {
    const sessionId = endedWithParity("odd");
    limitAt(0);
    const runner = fine();
    await runSessionReflection(sessionId, runner);
    expect(runner).not.toHaveBeenCalled();
    expect(getSessionById(sessionId)?.reflectionStatus).toBe("skipped");
    expect(getSessionById(sessionId)?.reflectionError).toContain("every other completed session");
  });

  it("reflects below the limit, and on even-numbered and failed sessions at it", async () => {
    for (const [parity, status, room] of [["odd", "completed", 1], ["even", "completed", 0], ["odd", "failed", 0]] as const) {
      const sessionId = endedWithParity(parity, status);
      limitAt(room);
      const runner = fine();
      await runSessionReflection(sessionId, runner);
      expect(runner).toHaveBeenCalledTimes(1);
      vi.unstubAllEnvs();
    }
  });

  it("runs a retry a person asked for, also after a restart re-queued it", async () => {
    const sessionId = endedWithParity("odd");
    updateSessionReflectionStatus(sessionId, "failed", "Not signed in");
    updateSessionReflectionStatus(sessionId, "pending", undefined, { requestedByPerson: true });
    limitAt(0);
    const runner = fine();
    const enqueue = vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockReturnValue(true);
    const bootTime = vi.spyOn(backgroundJobs, "processBootTimeIso").mockReturnValue(new Date(Date.now() + 60_000).toISOString());
    try {
      expect(recoverPendingReflections()).toBeGreaterThanOrEqual(1);
    } finally {
      enqueue.mockRestore();
      bootTime.mockRestore();
    }
    await runSessionReflection(sessionId, runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(getSessionById(sessionId)?.reflectionStatus).toBe("completed");
  });
});
