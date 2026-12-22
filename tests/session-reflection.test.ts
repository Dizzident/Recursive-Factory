import { mkdirSync, rmSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import {
  buildReflectionPrompt,
  formatReflectionText,
  parseReflectionResponse,
  REFLECTION_SCHEMA,
  runSessionReflection,
  scheduleSessionReflection
} from "@/lib/claude/session-reflection";
import {
  createSession,
  getSessionById,
  getSystemSettings,
  listImprovementTasks,
  setSessionPlan,
  transitionSessionStatus,
  updateSessionClaudeRuntime
} from "@/lib/mock-db";
import { integrationWorktreePath } from "@/lib/integration-state";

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
    agentId: "a-fullstack",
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
  it("asks the spec's reflection questions and includes details when there is no transcript", () => {
    const prompt = buildReflectionPrompt({ status: "failed", initialPrompt: "Add caching", plan: "1. Do it\nFailure: Build broke" }, false);
    expect(prompt).toContain("What went well? What didn't? What would you improve?");
    expect(prompt).toContain("FAILED");
    expect(prompt).toContain("## Original request\nAdd caching");
    expect(prompt).toContain("## Recorded failure\nBuild broke");
  });

  it("relies on the resumed transcript when available", () => {
    const prompt = buildReflectionPrompt({ status: "completed", initialPrompt: "Add caching", plan: "1. Do it" }, true);
    expect(prompt).not.toContain("## Original request");
  });

  it("asks to check rf/integration for an existing fix before listing an application improvement", () => {
    const session = { status: "completed" as const, initialPrompt: "Add caching", plan: "1. Do it" };
    const prompt = buildReflectionPrompt(session, true, [], "/srv/code/p-x/integration");
    expect(prompt).toContain("Before listing an application improvement, check the current rf/integration code in `/srv/code/p-x/integration` with Read, Grep and Glob for an existing fix");
    expect(prompt).toContain("Leave the item out if it is already fixed there.");
    expect(prompt).toContain('say "could not be checked against rf/integration" in its proposedChange');

    const without = buildReflectionPrompt(session, true);
    expect(without).toContain("There is no rf/integration checkout to read");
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
    expect(text).toContain("[agent prompt] Tell the agent where tests live");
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
    expect(tasks.find((task) => task.type === "scaffolding_update")?.targetAgentId).toBe("a-fullstack");
    expect(tasks.find((task) => task.type === "application_update")?.targetAgentId).toBeUndefined();
    expect(new Set(tasks.map((task) => task.id)).size).toBe(3);
  });

  it("resumes a fork of the execution session when one exists", async () => {
    const sessionId = endedSession();
    updateSessionClaudeRuntime({ sessionId, claudeSessionId: "claude-exec-1" });
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });

    await runSessionReflection(sessionId, runner);

    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({ resumeSessionId: "claude-exec-1", forkSession: true, projectId: "p-recursive-core", jsonSchema: REFLECTION_SCHEMA })
    );
  });

  it("names the project's integration checkout only when it exists", async () => {
    const sessionId = endedSession();
    const checkout = integrationWorktreePath(getSystemSettings().sourceCodeRoot, "p-recursive-core");
    const runner = runnerReturning({ ok: true, text: JSON.stringify(reflectionJson) });

    await runSessionReflection(sessionId, runner);
    expect(runner.mock.calls[0]![0].prompt).not.toContain(checkout);

    mkdirSync(checkout, { recursive: true });
    try {
      await runSessionReflection(sessionId, runner);
      expect(runner.mock.calls[1]![0].prompt).toContain(`\`${checkout}\``);
      expect(runner.mock.calls[1]![0].cwd).toBeUndefined();
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it("records failures so the UI can offer a retry", async () => {
    const sessionId = endedSession("failed");
    await runSessionReflection(sessionId, runnerReturning({ ok: false, code: "auth_unavailable", reason: "Not signed in" }));
    expect(getSessionById(sessionId)).toMatchObject({ reflectionStatus: "failed", reflectionError: "Not signed in" });

    await runSessionReflection(sessionId, runnerReturning({ ok: true, text: "no json here" }));
    expect(getSessionById(sessionId)?.reflectionError).toContain("expected format");
  });

  it("reflects again when the session ends again during a run", async () => {
    const sessionId = endedSession();
    const runner = vi.fn(async () => {
      if (runner.mock.calls.length === 1) {
        // Session resumed and re-completed while the first reflection was in flight.
        transitionSessionStatus(sessionId, "executing");
        transitionSessionStatus(sessionId, "completed");
      }
      return { ok: true as const, text: JSON.stringify(reflectionJson) };
    });

    await runSessionReflection(sessionId, runner);

    expect(runner).toHaveBeenCalledTimes(2);
    expect(getSessionById(sessionId)?.reflectionStatus).toBe("completed");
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
