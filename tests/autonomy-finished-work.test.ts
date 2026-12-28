import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { classifyAgentMessage, concludeFinishedTurn, evaluateFinishedSession, inspectCheckout, isReviewable, MAX_UNFINISHED_HANDBACKS, scanFinishedSessions , summarizeCheckOutput } from "@/lib/autonomy/finished-work";
import { listAutopilotAudit, getSessionById, listAttentionItems, noteAgentWorkingFor } from "./autonomy-db";
import { isHostDraining, noteHostDraining } from "@/lib/agent-host/backoff";
import { answerDecision } from "@/lib/autonomy/decisions";
import { describeAcceptanceProblems } from "@/lib/autonomy/policy";
import { getAttentionItem, patchSession, recordAgentTurn, recordClaudeUsage } from "@/lib/mock-db";
import { deliveryRunsFor } from "@/lib/workflows/delivery";
import { PROJECT, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";

const hasScript = () => true;

describe("classifying the agent's last message", () => {
  it.each([
    ["All done. Tests pass.", "done"],
    ["", "done"],
    ["I changed two files.\n\nWhich option do you prefer, A or B?", "question"],
    ["Should I also update the docs?", "question"],
    ["I am blocked: the CI token is missing.", "blocker"],
    ["This needs a human decision before I continue.", "blocker"]
  ])("%s -> %s", (text, kind) => {
    expect(classifyAgentMessage(text)).toBe(kind);
  });

  const report = (middle: string, end = "Everything is committed on rf/workflows; typecheck and tests pass.") =>
    ["The workflow engine is in place: seven commits on rf/workflows.", "## What changed\n- Runs, threads and the daily cycle.", middle, end].join("\n\n");

  it("treats a finished report that describes the app's own approvals as done (real cases)", () => {
    expect(classifyAgentMessage(report("**Where it falls short**\n- A release needs a human decision at each step; the app cannot merge or deploy."))).toBe("done");
    expect(classifyAgentMessage(report("- Raising a budget does not need your approval; tell me if it should."))).toBe("done");
    expect(classifyAgentMessage(report("Once merged, add this line to the change log:\n\n> Sessions cannot proceed without a person for hard stops."))).toBe("done");
  });

  it("still sees a blocker said at the start or at the end of a long report", () => {
    expect(classifyAgentMessage(["I am blocked: the test database is missing.", "## Notes\n- a", "- b", "That is all."].join("\n\n"))).toBe("blocker");
    expect(classifyAgentMessage(report("- Lint added.", "I cannot proceed without the GitHub token being reconnected."))).toBe("blocker");
    expect(classifyAgentMessage(report("- Lint added.", "Should I also split the release workflow?"))).toBe("question");
  });
});

describe("inspecting the checkout", () => {
  it("reports branch, commits ahead, cleanliness and check results", async () => {
    const { runner, calls } = fakeRunner({ branch: "rf/session-s-1", ahead: 3 });
    const inspection = await inspectCheckout(PROJECT, { runner, hasScript });
    expect(inspection).toMatchObject({ branch: "rf/session-s-1", commitsAhead: 3, clean: true, typecheck: "passed", tests: "passed", onDefaultBranch: false });
    expect(calls).toEqual(expect.arrayContaining(["npm run typecheck", "npm test"]));
  });

  it("skips the expensive checks until the work is committed and clean", async () => {
    for (const state of [{ ahead: 0 }, { dirty: " M lib/a.ts" }]) {
      const { runner, calls } = fakeRunner(state);
      const inspection = await inspectCheckout(PROJECT, { runner, hasScript });
      expect(inspection.typecheck).toBe("unavailable");
      expect(calls.some((call) => call.startsWith("npm"))).toBe(false);
    }
  });

  it("treats a project without the scripts as unverifiable", async () => {
    const { runner } = fakeRunner();
    expect(await inspectCheckout(PROJECT, { runner, hasScript: () => false })).toMatchObject({ typecheck: "unavailable", tests: "unavailable" });
  });
});

describe("applying session_acceptance to finished work", () => {
  it("completes the session automatically when the checks pass (Balanced)", async () => {
    const session = executingSession();
    const { runner } = fakeRunner();
    const result = await evaluateFinishedSession(session.id, { runner, hasScript });
    expect(result.action).toBe("accepted");
    expect(getSessionById(session.id)?.status).toBe("completed");
    expect(listAutopilotAudit(PROJECT).map((entry) => entry.kind)).toContain("automatic");
    expect(listAutopilotAudit(PROJECT).some((entry) => entry.ruleId === "merge_to_default_branch" && entry.kind === "recorded")).toBe(true);
    expect(listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision")).toHaveLength(0);
  });

  const restarted = () => vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
  const messageOf = (startAgent: ReturnType<typeof restarted>) => (startAgent.mock.calls.at(-1) as unknown as [{ message: string }])[0].message;

  it.each([
    ["unsaved changes", { dirty: " M lib/a.ts" }, "Some changes are not committed: M lib/a.ts."],
    ["failing type check", { typecheck: 1 }, "The type check failed."],
    ["failing tests", { tests: 1 }, "The tests failed."]
  ])("sends unfinished work back to its agent without asking a person: %s", async (_name, state, problem) => {
    const session = executingSession();
    const startAgent = restarted();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner(state).runner, hasScript, startAgent: startAgent as never });
    expect(result).toMatchObject({ action: "unfinished_handed_back", reasons: [problem] });
    expect(messageOf(startAgent)).toContain(problem);
    expect(messageOf(startAgent)).toContain("end your turn only when the working copy is clean and the checks pass");
    expect(getSessionById(session.id)?.status).toBe("executing");
    expect(listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision")).toHaveLength(0);
    expect(listAutopilotAudit(PROJECT).some((entry) => entry.summary === `Sent ${session.id} back to finish its work (round 1)`)).toBe(true);
  });

  it("never puts a secret from a file name or check output into the hand-back", async () => {
    const session = executingSession();
    const startAgent = restarted();
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    await evaluateFinishedSession(session.id, { runner: fakeRunner({ dirty: ` M config/${secret}.json` }).runner, hasScript, startAgent: startAgent as never });
    expect(messageOf(startAgent)).not.toContain(secret);
  });

  it.each([
    ["the agent asked for a person under a Guided policy", "guided", "Done.\n\nThe retention period needs a human decision; I guessed 14 days.\n\nThe rest works.", { dirty: " M lib/a.ts" }],
    ["the agent asked for a person", "autonomous", "I am blocked and this needs a human decision.", { dirty: " M lib/a.ts" }],
    ["nothing was committed (maybe already done)", "balanced", "Done.", { ahead: 0 }]
  ] as const)("still asks a person about unfinished work when %s", async (_name, preset, lastText, state) => {
    setPolicy(preset);
    const session = executingSession({ lastText });
    const startAgent = restarted();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner(state).runner, hasScript, startAgent: startAgent as never });
    expect(result.action).toBe("asked");
    expect(startAgent).not.toHaveBeenCalled();
  });

  it.each([
    ["unsaved files", { dirty: " M lib/a.ts" }],
    ["failed tests", { tests: 1 }]
  ])("sends %s back under a Guided policy too, and still asks before anything is accepted", async (_name, state) => {
    setPolicy("guided");
    const session = executingSession();
    const startAgent = restarted();
    const evaluate = (checkout: object) => evaluateFinishedSession(session.id, { runner: fakeRunner(checkout).runner, hasScript, startAgent: startAgent as never });
    expect((await evaluate(state)).action).toBe("unfinished_handed_back");
    recordAgentTurn(session.id, { state: "idle", subtype: "success", endedAt: new Date(Date.now() + 5000).toISOString(), lastText: "Done." });
    expect((await evaluate({})).action).toBe("asked");
    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("sends unfinished work back under a Guided policy only within the spend budget, and not past the failure limit", async () => {
    setPolicy("guided", { escalation: { maxFailures: 1 } });
    const evaluate = async (id: string) => {
      const startAgent = restarted();
      const result = await evaluateFinishedSession(id, { runner: fakeRunner({ tests: 1 }).runner, hasScript, startAgent: startAgent as never });
      return [result.action, startAgent.mock.calls.length];
    };
    const session = executingSession();
    expect(await evaluate(session.id)).toEqual(["unfinished_handed_back", 1]);
    recordAgentTurn(session.id, { state: "idle", subtype: "success", endedAt: new Date(Date.now() + 5000).toISOString(), lastText: "Done." });
    expect(await evaluate(session.id)).toEqual(["asked", 0]);
    const costly = executingSession();
    recordClaudeUsage({ projectId: PROJECT, source: "session", refId: "s-cost", costUsd: 100_000 });
    expect(await evaluate(costly.id)).toEqual(["asked", 0]);
  });

  it("leaves finished work for later while the agent host is updated, for half an hour at most", async () => {
    const session = executingSession();
    const evaluate = () => evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript });
    try {
      noteHostDraining(true);
      // Said again by every pass: the time counts from the first.
      noteHostDraining(true, Date.now() + 29 * 60_000);
      expect([isHostDraining(), isHostDraining(Date.now() + 31 * 60_000)]).toEqual([true, false]);
      expect(await evaluate()).toEqual({ action: "skipped", reason: "the agent host is being updated" });
      expect(listAttentionItems({ status: "open" })).toEqual([]);
      noteHostDraining(false);
      expect(await evaluate()).not.toMatchObject({ action: "skipped" });
    } finally {
      noteHostDraining(false);
    }
  });

  it("offers \"already done\" for work without commits, and completes the session with it", async () => {
    const session = executingSession({ lastText: "The task was already done; nothing to change." });
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ ahead: 0 }).runner, hasScript });
    if (result.action !== "asked") throw new Error(result.action);
    const item = getAttentionItem(result.decisionId)!;
    expect(item.decision!.options.map((option) => [option.id, option.label])).toEqual([["accept", "Already done"], ["keep_going", "Ask the agent to keep going"], ["stop", "Stop this work"]]);
    // A person still decides: no answer is suggested.
    expect(item.recommendation).toContain("No suggested answer");
    expect(await answerDecision({ itemId: item.id, user: { id: "u-admin", role: "admin" }, optionId: "accept" })).toMatchObject({ ok: true });
    expect(getSessionById(session.id)).toMatchObject({ status: "completed" });
  });

  it.each([
    ["git fails", { status: 128, stdout: "" }],
    ["git answers no number", { status: 0, stdout: "" }]
  ])("never says that nothing was saved when the commits cannot be counted: %s", async (_name, answer) => {
    const { runner } = fakeRunner({ changedFiles: "lib/x.ts\n" });
    const session = executingSession({ lastText: "Done." });
    const result = await evaluateFinishedSession(session.id, {
      runner: async (input) => (input.args[0] === "rev-list" ? { ...answer, stderr: "", timedOut: false } : runner(input)),
      hasScript
    });
    if (result.action !== "asked") throw new Error(result.action);
    const item = getAttentionItem(result.decisionId)!;
    expect(item.decision!.options[0].label).toBe("Accept the work");
    expect(item.detail).not.toContain("none was saved");
    expect(item.detail).not.toContain("no saved changes");
    expect(item.detail).toContain("could not be counted");
  });

  it("takes work whose commits and files cannot be told for work that may change a protected file", async () => {
    const { runner } = fakeRunner();
    const session = executingSession({ lastText: "Done." });
    const result = await evaluateFinishedSession(session.id, {
      runner: async (input) => (input.args[0] === "rev-list" || input.args.includes("--name-only") ? { status: 128, stdout: "", stderr: "", timedOut: false } : runner(input)),
      hasScript
    });
    if (result.action !== "asked") throw new Error(result.action);
    expect(getAttentionItem(result.decisionId)!.decision!.ruleId).toBe("hard_stop:policy_change");
  });

  it("keeps \"Accept the work\" when something is not saved", async () => {
    const session = executingSession({ lastText: "Done. A person should delete scratch.log." });
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ ahead: 0, dirty: "?? scratch.log" }).runner, hasScript });
    if (result.action !== "asked") throw new Error(result.action);
    expect(getAttentionItem(result.decisionId)!.decision!.options[0].label).toBe("Accept the work");
  });

  it("asks a person after the retry limit instead of sending unfinished work back forever", async () => {
    const session = executingSession();
    const startAgent = restarted();
    let last;
    for (let i = 0; i < 6; i += 1) {
      recordAgentTurn(session.id, { state: "idle", subtype: "success", endedAt: new Date(Date.now() + (i + 1) * 1000).toISOString(), lastText: "Done." });
      last = await evaluateFinishedSession(session.id, { runner: fakeRunner({ tests: 1 }).runner, hasScript, startAgent: startAgent as never });
    }
    expect(last).toMatchObject({ action: "asked" });
    expect(startAgent.mock.calls.length).toBe(MAX_UNFINISHED_HANDBACKS);
  });

  it.each([
    ["a blocker in the middle of a long report", "I changed the dispatcher.\n\nI am blocked on the schema version: two sessions took 14.\n\nThe rest of the steps are done."],
    ["a leftover a person must delete", "Done.\n\n`scratch.log` is left in the worktree because rm is denied; a person should delete it."],
    ["leftovers it could not remove", "All steps are finished.\n\nThere are leftovers I could not remove in tmp/."]
  ])("asks a person instead of sending it back when the agent's message says %s", async (_name, lastText) => {
    const session = executingSession({ lastText });
    const startAgent = restarted();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ dirty: "?? scratch.log" }).runner, hasScript, startAgent: startAgent as never });
    expect(result.action).toBe("asked");
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("asks a person when the same files are still uncommitted after a hand-back, and tells the agent not to commit leftovers", async () => {
    const session = executingSession();
    const startAgent = restarted();
    const deps = { runner: fakeRunner({ dirty: "?? notes/debug.log" }).runner, hasScript, startAgent: startAgent as never };
    expect((await evaluateFinishedSession(session.id, deps)).action).toBe("unfinished_handed_back");
    expect(messageOf(startAgent)).toContain("Do not commit scratch output, leftovers or anything that may hold sensitive data");
    recordAgentTurn(session.id, { state: "idle", subtype: "success", endedAt: new Date(Date.now() + 5000).toISOString(), lastText: "Done." });
    expect((await evaluateFinishedSession(session.id, deps)).action).toBe("asked");
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no commits", { ahead: 0 }, /no saved changes/],
    ["unsaved changes", { dirty: " M lib/a.ts" }, /not clean/],
    ["failing type check", { typecheck: 1 }, /type check failed/],
    ["failing tests", { tests: 1 }, /tests failed/]
  ])("raises a decision instead when there are %s and the agent cannot be restarted", async (_name, state, reason) => {
    const session = executingSession();
    const { runner } = fakeRunner(state);
    const startAgent = vi.fn(async () => ({ ok: false as const, reason: "host down" }));
    const result = await evaluateFinishedSession(session.id, { runner, hasScript, startAgent: startAgent as never });
    expect(result.action).toBe("asked");
    expect(getSessionById(session.id)?.status).toBe("executing");
    const [decision] = listAttentionItems({ status: "open" });
    expect(decision.kind).toBe("decision");
    expect(decision.detail).toMatch(reason);
    expect(decision.decision?.ruleId).toBe("session_acceptance");
    expect(decision.decision?.options.map((option) => option.id)).toEqual(["accept", "keep_going", "stop"]);
    expect(decision.link).toBe(`/projects/${PROJECT}/sessions/${session.id}`);
  });

  it("asks in Guided mode even when everything passes", async () => {
    setPolicy("guided");
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript });
    expect(result.action).toBe("asked");
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("asks a plain-language question when the agent ended by asking one, without inspecting the checkout", async () => {
    const session = executingSession({ lastText: "I need the API key for the staging server. Which one should I use?" });
    const { runner, calls } = fakeRunner();
    const result = await evaluateFinishedSession(session.id, { runner, hasScript });
    expect(result.action).toBe("asked");
    expect(calls).toEqual([]);
    const [decision] = listAttentionItems({ status: "open" });
    expect(decision.decision?.action).toEqual({ type: "agent_question", sessionId: session.id });
    expect(decision.detail).toContain("API key for the staging server");
    expect(decision.decision?.options.find((option) => option.id === "answer")?.needsText).toBe(true);
  });

  it("treats a reported blocker as a hard stop", async () => {
    setPolicy("autonomous");
    const session = executingSession({ lastText: "I am blocked and this needs a human decision." });
    await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript });
    expect(listAttentionItems({ status: "open" })[0].decision?.ruleId).toBe("hard_stop:agent_requested");
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("asks about the same finished turn only once", async () => {
    setPolicy("guided");
    const session = executingSession();
    const deps = { runner: fakeRunner().runner, hasScript };
    const first = await evaluateFinishedSession(session.id, deps);
    const second = await evaluateFinishedSession(session.id, deps);
    expect(first).toMatchObject({ action: "asked", created: true });
    expect(second).toMatchObject({ action: "skipped", reason: "already decided for this turn" });
    expect(listAttentionItems().filter((item) => item.kind === "decision")).toHaveLength(1);
  });

  it("raises a decision when the checkout cannot be inspected", async () => {
    setPolicy("autonomous");
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ throwOn: "git rev-parse" }).runner, hasScript });
    expect(result.action).toBe("asked");
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("ignores sessions whose agent is still working or that are not executing", async () => {
    const working = executingSession({ idle: false });
    noteAgentWorkingFor(working.id);
    expect((await evaluateFinishedSession(working.id, { runner: fakeRunner().runner, hasScript })).action).toBe("skipped");
    expect((await evaluateFinishedSession("s-nope")).action).toBe("skipped");
  });

  it("scans every idle executing session once", async () => {
    setPolicy("autonomous");
    const a = executingSession();
    const b = executingSession({ idle: false });
    const results = await scanFinishedSessions({ runner: fakeRunner().runner, hasScript });
    expect(results).toHaveLength(1);
    expect(getSessionById(a.id)?.status).toBe("completed");
    expect(getSessionById(b.id)?.status).toBe("executing");
  });
});

describe("summarizing check output for a decision", () => {
  it("drops colour codes and JSON log lines and lists failing tests first", () => {
    const output = [
      '{"level":"error","message":"job failed","scope":"claude.background-jobs"}',
      "\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m tests/playbooks-runner.test.ts > loop > queues a review",
      "\u001b[31mAssertionError\u001b[39m: expected 'completed' to be 'failed'",
      " Test Files  1 failed | 57 passed (58)",
      "      Tests  1 failed | 534 passed (535)"
    ].join("\n");
    const summary = summarizeCheckOutput(output);
    expect(summary).not.toMatch(/\u001b/);
    expect(summary).not.toContain('"level"');
    expect(summary.startsWith("Failing:\n- FAIL tests/playbooks-runner.test.ts > loop > queues a review")).toBe(true);
    expect(summary).toContain("Tests  1 failed | 534 passed (535)");
    expect(summary).toContain("AssertionError: expected 'completed' to be 'failed'");
  });
});

describe("work sent back to update onto the integration branch", () => {
  const handedBack = (status: "conflict" | "checks_failed" | "changes_requested" = "conflict") => {
    setPolicy("balanced");
    const session = executingSession();
    patchSession(session.id, { integrationState: { status, attempts: 1, message: "Conflicting files: app/page.tsx.", queuedAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
    return session;
  };

  it("sends it back again, without checks or owner review, when the branch still lacks the integration branch", async () => {
    const session = handedBack();
    const { runner, calls } = fakeRunner({ containsIntegration: 1 });
    const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
    const result = await evaluateFinishedSession(session.id, { runner, hasScript, startAgent: startAgent as never });
    expect(result).toMatchObject({ action: "integration_update_requested" });
    const message = (startAgent.mock.calls[0] as unknown as [{ message: string }])[0].message;
    expect(message).toContain("git merge rf/integration");
    expect(message).toContain("Conflicting files: app/page.tsx.");
    expect(calls.some((line) => line.startsWith("npm"))).toBe(false);
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("asks for every case of the broken rule when it repeats a review's requested changes", async () => {
    const session = handedBack("changes_requested");
    const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ containsIntegration: 1 }).runner, hasScript, startAgent: startAgent as never });
    expect(result).toMatchObject({ action: "integration_update_requested" });
    const message = (startAgent.mock.calls[0] as unknown as [{ message: string }])[0].message;
    expect(message).toMatch(/other cases of that rule/);
  });

  it("asks a person instead of restarting a retried session that is over the spend budget", async () => {
    const session = handedBack();
    patchSession(session.id, { integrationState: { ...getSessionById(session.id)!.integrationState!, status: "conflict", retried: true, queuedAt: "", updatedAt: "" } });
    recordClaudeUsage({ projectId: PROJECT, source: "session", refId: "s-cost", costUsd: 100_000 });
    const startAgent = vi.fn();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ containsIntegration: 1 }).runner, hasScript, startAgent: startAgent as never });
    expect(result).toMatchObject({ action: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("restarts no retried session over the spend budget for unfinished work or owners' changes", async () => {
    setPolicy("balanced");
    const session = executingSession();
    patchSession(session.id, { integrationState: { status: "conflict", retried: true, attempts: 1, queuedAt: "", updatedAt: "" } });
    recordClaudeUsage({ projectId: PROJECT, source: "session", refId: "s-cost", costUsd: 100_000 });
    const startAgent = vi.fn();
    const deps = { runner: fakeRunner({ containsIntegration: 0, tests: 1 }).runner, hasScript, startAgent: startAgent as never };
    expect(await evaluateFinishedSession(session.id, deps)).toMatchObject({ action: "asked" });

    const passed = { commitsAhead: 2, clean: true, dirtyFiles: [], typecheck: "passed", tests: "passed", lint: "passed", changedFiles: [] } as unknown as Parameters<typeof concludeFinishedTurn>[2];
    const review = { status: "changes_requested", reasons: ["Fix it"], decisions: [], files: [] } as unknown as Parameters<typeof concludeFinishedTurn>[3];
    const turn = { endedAt: new Date(Date.now() + 5000).toISOString(), lastText: "Done." };
    recordAgentTurn(session.id, { state: "idle", subtype: "success", ...turn });
    expect(await concludeFinishedTurn(session.id, { id: getSessionById(session.id)!.agentTurn!.id, ...turn }, passed, review, deps)).toMatchObject({ action: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("carries on to the usual checks once the branch contains the integration branch", async () => {
    const session = handedBack("checks_failed");
    const { runner, calls } = fakeRunner({ containsIntegration: 0 });
    const startAgent = vi.fn();
    await evaluateFinishedSession(session.id, { runner, hasScript, startAgent: startAgent as never });
    expect(startAgent).not.toHaveBeenCalled();
    expect(calls).toContain("npm test");
  });

  it("asks a person after the retry limit instead of handing back forever", async () => {
    const session = handedBack();
    const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
    let last;
    for (let i = 0; i < 6; i += 1) {
      recordAgentTurn(session.id, { state: "idle", subtype: "success", endedAt: new Date(Date.now() + (i + 1) * 1000).toISOString(), lastText: "Done." });
      last = await evaluateFinishedSession(session.id, { runner: fakeRunner({ containsIntegration: 1 }).runner, hasScript, startAgent: startAgent as never });
    }
    expect(last).toMatchObject({ action: "asked" });
    expect(startAgent.mock.calls.length).toBeLessThan(6);
  });
});

describe("areas from what a session really changed", () => {
  it("replaces the guessed areas with the files on its branch once it has commits", async () => {
    setPolicy("guided");
    const session = executingSession();
    patchSession(session.id, { areas: ["docs/AGENT_HOST", "docs/OWNERS", "lib/aaa", "lib/zzz"] });
    await evaluateFinishedSession(session.id, { runner: fakeRunner({ ahead: 2, changedFiles: "lib/aaa/x.ts\nAGENTS.md\ntests/aaa.test.ts\n" }).runner, hasScript });
    expect(getSessionById(session.id)?.areas).toEqual(["lib/aaa/x", "shared:AGENTS.md", "tests/aaa"]);
  });

  it("keeps the recorded areas when the branch has no commits or the diff fails", async () => {
    setPolicy("guided");
    const session = executingSession();
    patchSession(session.id, { areas: ["lib/zzz"] });
    await evaluateFinishedSession(session.id, { runner: fakeRunner({ ahead: 0, changedFiles: "lib/aaa/x.ts" }).runner, hasScript });
    expect(getSessionById(session.id)?.areas).toEqual(["lib/zzz"]);
  });
});

describe("finished work that changes the policy engine", () => {
  const decisionFor = (sessionId: string) => listAttentionItems({ status: "open" }).find((item) => item.decision?.action?.type === "accept_work" && "sessionId" in item.decision.action && item.decision.action.sessionId === sessionId);

  // The person's yes is asked in the day's one question, from the files of the merge itself, whoever reviewed them
  // (decision 0066; tests/must-ask-main-door-asked.test.ts, tests/gate-conformance/finished.scenarios.ts).
  it("asks nobody about it here, even when no owner reviewed it", async () => {
    setPolicy("autonomous");
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ ahead: 2, changedFiles: "lib/autonomy/policy.ts\ntests/autonomy-hard-stops.test.ts\n" }).runner, hasScript });
    expect(result).toMatchObject({ action: "accepted" });
    expect(decisionFor(session.id)).toBeUndefined();
  });

  it("asks when the changed files cannot be read, and accepts ordinary work", async () => {
    setPolicy("autonomous");
    const unreadable = executingSession();
    expect(await evaluateFinishedSession(unreadable.id, { runner: fakeRunner({ ahead: 2, throwOn: "git diff" }).runner, hasScript })).toMatchObject({ action: "asked" });
    expect(decisionFor(unreadable.id)?.detail).toContain("could not read which files");
    const ordinary = executingSession();
    expect(await evaluateFinishedSession(ordinary.id, { runner: fakeRunner({ ahead: 2, changedFiles: "lib/aaa/x.ts\n" }).runner, hasScript })).toMatchObject({ action: "accepted" });
  });
});

describe("lint on finished work (it-593)", () => {
  const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const restarted = () => vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
  const decisions = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");

  it("runs the lint script, with its own timeout, and accepts work that passes", async () => {
    const { runner, calls } = fakeRunner();
    const seen: number[] = [];
    const inspection = await inspectCheckout(PROJECT, { runner: (input) => (input.args.join(" ") === "run lint" && seen.push(input.timeoutMs), runner(input)), hasScript });
    expect(inspection.lint).toBe("passed");
    expect(calls).toContain("npm run lint");
    expect(seen).toEqual([5 * 60_000]);
  });

  it("skips a project without a lint script and accepts its work", async () => {
    const without = (_cwd: string, name: string) => name !== "lint";
    const { runner, calls } = fakeRunner({ lint: 1 });
    expect((await inspectCheckout(PROJECT, { runner, hasScript: without })).lint).toBe("skipped");
    expect(calls).not.toContain("npm run lint");
    const session = executingSession();
    expect((await evaluateFinishedSession(session.id, { runner, hasScript: without })).action).toBe("accepted");
  });

  it.each([
    ["fails", { lint: 1 }, "The lint check failed.", "a.ts 1:1 error no-undef"],
    ["times out", { lintTimesOut: true }, "The lint check timed out.", "Timed out after 5 minutes."]
  ])("sends work back when lint %s", async (_name, state, reason, output) => {
    const session = executingSession();
    const startAgent = restarted();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner(state).runner, hasScript, startAgent: startAgent as never });
    expect(result).toMatchObject({ action: "unfinished_handed_back", reasons: [reason] });
    expect(JSON.stringify(startAgent.mock.calls)).toContain(output);
  });

  it("never puts a secret from lint output into the hand-back or the records", async () => {
    const session = executingSession();
    const startAgent = restarted();
    await evaluateFinishedSession(session.id, { runner: fakeRunner({ lint: 1, lintOutput: `a.ts 1:1 error ${SECRET}` }).runner, hasScript, startAgent: startAgent as never });
    expect(JSON.stringify(startAgent.mock.calls)).toContain("The lint check failed.");
    expect(JSON.stringify(startAgent.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify([listAutopilotAudit(PROJECT), listAttentionItems({}), deliveryRunsFor(session.id)])).not.toContain(SECRET);
  });

  it("asks a person with the lint result, redacted, when the policy asks", async () => {
    setPolicy("guided");
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ lint: 1, lintOutput: `a.ts 1:1 error ${SECRET}` }).runner, hasScript });
    expect(result.action).toBe("asked");
    expect(decisions()[0]).toMatchObject({ severity: "warning" });
    expect(decisions()[0].detail).toContain("Lint: FAILED");
    expect(decisions()[0].detail).toContain("Lint output:");
    expect(JSON.stringify([listAttentionItems({}), listAutopilotAudit(PROJECT), deliveryRunsFor(session.id)])).not.toContain(SECRET);
  });

  it("counts a lint failure as a repeated check failure and keeps the work from the owners", () => {
    const failed = { commitsAhead: 1, clean: true, typecheck: "passed", tests: "passed", lint: "failed" } as const;
    expect(describeAcceptanceProblems(failed)).toEqual(["the lint check failed"]);
    expect(isReviewable(failed)).toBe(false);
    // Stored before lint was run.
    const old = { commitsAhead: 1, clean: true, typecheck: "passed", tests: "passed" } as const;
    expect(describeAcceptanceProblems(old)).toEqual([]);
    expect(isReviewable(old)).toBe(true);
  });
});

describe("the priority and timeout wording of the finished-work checks", () => {
  const NOTE = "This check did not pass and gave no result. The host may have been busy, and a hang in the code can also cause this. Run the check again before searching for a bug.";

  it("starts the three npm checks at a lower priority, and no git command", async () => {
    const { runner } = fakeRunner();
    const inputs: Array<Parameters<typeof runner>[0]> = [];
    await inspectCheckout(PROJECT, { runner: (input) => (inputs.push(input), runner(input)), hasScript: () => true });
    expect(inputs.filter((input) => input.command === "npm").map((input) => [input.args.join(" "), input.niceness])).toEqual([["run typecheck", 5], ["test", 5], ["run lint", 5]]);
    const git = inputs.filter((input) => input.command === "git");
    expect(git.length).toBeGreaterThan(0);
    expect(git.filter((input) => input.niceness !== undefined)).toEqual([]);
  });

  it("says that a timed-out check did not pass and must be run again", async () => {
    const inspection = await inspectCheckout(PROJECT, { runner: fakeRunner({ testsTimeOut: true }).runner, hasScript: () => true });
    expect(inspection.testsOutput).toMatch(/^Timed out after 30 minutes\. It ran /);
    expect(inspection.testsOutput).toContain(NOTE);
  });

  it("adds no such note to an ordinary failure", async () => {
    const inspection = await inspectCheckout(PROJECT, { runner: fakeRunner({ tests: 1 }).runner, hasScript: () => true });
    expect(inspection.tests).toBe("failed");
    expect(inspection.testsOutput).not.toContain("gave no result");
  });
});
