import { startTestHost } from "./agent-host-harness";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

// Passes through, so a test can replace one start: the answer to a budget question starts the agent itself.
vi.mock("@/lib/claude/background-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/claude/background-runtime")>();
  return { ...actual, startAgentInBackground: vi.fn(actual.startAgentInBackground) };
});

import { answerDecision } from "@/lib/autonomy/decisions";
import { setPolicy } from "./autonomy-helpers";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { findLiveRuntimeTabForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { findInterruptedSessions, recoverInterruptedSessions, restartSession, RESTART_MESSAGE } from "@/lib/autonomy/recovery";
import { noteAgentTurnEnded } from "@/lib/autonomy/turns";
import { allowSessionOverBudget, checkEscalation, failureCount, hasSpendAllowance } from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { createSession, getSessionById, listAttentionItems, listAutopilotAudit, listClaudeUsage, setSessionPlan, transitionSessionStatus, updateSessionClaudeRuntime } from "@/lib/mock-db";
import { PROJECT, clearBusyProject, executingSession } from "./autonomy-helpers";

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => boolean; killed: boolean };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit("exit", 0, null);
    return true;
  };
  return child;
}

const hostClients = new Map<unknown, import("@/lib/agent-host/client").HostClient>();
/** An in-process agent host whose Claude processes are made by `spawn` (the fake child); one host per spawn function. */
async function hostFor(spawn: unknown) {
  const known = hostClients.get(spawn);
  if (known) {
    return known;
  }
  const started = await startTestHost({ spawnImpl: spawn as never });
  hostClients.set(spawn, started.client);
  return started.client;
}

const authOk = async () => ({ mode: "api_key" as const, env: {} as NodeJS.ProcessEnv, info: { mode: "api_key" as const } });
const later = new Date(Date.now() + 10 * 60_000);

function stdinOf(child: ReturnType<typeof fakeChild>): string {
  return String(child.stdin.read() ?? "");
}

beforeEach(() => {
  clearBusyProject();
});

describe("starting the agent without a browser", () => {
  it("sends the execution prompt to a session that never had a conversation", async () => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Add a toggle" });
    setSessionPlan(session.id, "Steps:\n1. Add it");
    const child = fakeChild();
    const spawn = vi.fn(() => child as never);
    const started = await startAgentInBackground({ sessionId: session.id }, { resolveAuth: authOk, client: await hostFor(spawn) });
    expect(started).toMatchObject({ ok: true, alreadyRunning: false });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(stdinOf(child)).toContain("## Approved plan");
    expect(getSessionById(session.id)).toMatchObject({ status: "executing", agentTurn: { state: "working" } });
  });

  it("resumes the conversation with a short message and never re-sends the execution prompt", async () => {
    const session = executingSession({ idle: false });
    updateSessionClaudeRuntime({ sessionId: session.id, claudeSessionId: "claude-abc" });
    const child = fakeChild();
    const spawn = vi.fn(() => child as never);
    await startAgentInBackground({ sessionId: session.id, message: RESTART_MESSAGE }, { resolveAuth: authOk, client: await hostFor(spawn) });
    const args = (spawn.mock.calls[0] as unknown as [string, string[]])[1];
    expect(args[args.indexOf("--resume") + 1]).toBe("claude-abc");
    const sent = stdinOf(child);
    expect(sent).toContain("git status");
    expect(sent).not.toContain("Approved plan");
  });

  it("keeps recording output and the turn state with no browser attached", async () => {
    const session = executingSession({ idle: false });
    const child = fakeChild();
    await startAgentInBackground({ sessionId: session.id, message: RESTART_MESSAGE }, { resolveAuth: authOk, client: await hostFor(vi.fn(() => child as never)) });
    const lines = [
      { type: "system", subtype: "init", session_id: "claude-new" },
      { type: "assistant", message: { content: [{ type: "text", text: "Working on it" }] } },
      { type: "result", subtype: "success", result: "All done. Tests pass.", session_id: "claude-new", total_cost_usd: 0.42 }
    ];
    child.stdout.write(lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    // Wait for the result line, not a fixed 20 ms: under a full parallel run the output arrived later (2026-12-22).
    await vi.waitFor(() => expect(getSessionById(session.id)?.agentTurn?.state).toBe("idle"), { timeout: 5000 });
    expect(getSessionById(session.id)).toMatchObject({
      claudeSessionId: "claude-new",
      status: "executing",
      agentTurn: { state: "idle", subtype: "success", lastText: "All done. Tests pass." }
    });
    expect(listClaudeUsage(PROJECT, "2000-01-01").some((usage) => usage.costUsd === 0.42 && usage.refId === session.id)).toBe(true);
  });

  it("marks the session failed when Claude reports a non-success result", async () => {
    const session = executingSession({ idle: false });
    const child = fakeChild();
    await startAgentInBackground({ sessionId: session.id, message: "go" }, { resolveAuth: authOk, client: await hostFor(vi.fn(() => child as never)) });
    child.stdout.write(JSON.stringify({ type: "result", subtype: "error_max_turns", result: "Out of turns" }) + "\n");
    await vi.waitFor(() => expect(getSessionById(session.id)?.status).toBe("failed"), { timeout: 5000 });
  });

  it("reuses the live process: a browser attaches to it and a second start only sends the message", async () => {
    const session = executingSession({ idle: false });
    const child = fakeChild();
    const spawn = vi.fn(() => child as never);
    await startAgentInBackground({ sessionId: session.id, message: "first" }, { resolveAuth: authOk, client: await hostFor(spawn) });
    expect(hasLiveRuntimeForAppSession(session.id)).toBe(true);
    expect(findLiveRuntimeTabForAppSession(session.id, "u-admin")).toBe("autopilot");
    expect(findLiveRuntimeTabForAppSession(session.id, "u-power")).toBeUndefined();
    stdinOf(child);
    const again = await startAgentInBackground({ sessionId: session.id, message: "second" }, { resolveAuth: authOk, client: await hostFor(spawn) });
    expect(again).toMatchObject({ ok: true, alreadyRunning: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(stdinOf(child)).toContain("second");
  });

  it("refuses to start when Claude is not signed in", async () => {
    const session = executingSession({ idle: false });
    const spawn = vi.fn();
    const result = await startAgentInBackground(
      { sessionId: session.id },
      { resolveAuth: async () => ({ mode: "unavailable" as const, env: {} as NodeJS.ProcessEnv, info: { mode: "unavailable" as const, reason: "No login" } }), client: await hostFor(spawn) }
    );
    expect(result).toMatchObject({ ok: false, authUnavailable: true, reason: "No login" });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("recovering interrupted sessions", () => {
  it("finds executing sessions without a live process, but not finished or very recent ones", () => {
    const interrupted = executingSession({ idle: false });
    const finished = executingSession({ idle: true });
    const completed = executingSession({ idle: false });
    transitionSessionStatus(completed.id, "completed");
    const ids = findInterruptedSessions(later).map((session) => session.id);
    expect(ids).toContain(interrupted.id);
    expect(ids).not.toContain(finished.id);
    expect(ids).not.toContain(completed.id);
    expect(findInterruptedSessions().map((session) => session.id)).not.toContain(interrupted.id);
  });

  it("resumes each one in the background with the restart message and audits it", async () => {
    const session = executingSession({ idle: false });
    const start = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs", alreadyRunning: false }));
    const results = await recoverInterruptedSessions({ start, now: later });
    expect(results).toEqual([{ sessionId: session.id, outcome: "resumed" }]);
    expect(start).toHaveBeenCalledWith({ sessionId: session.id, message: RESTART_MESSAGE });
    expect(RESTART_MESSAGE).toMatch(/git status.*git log.*approved plan/s);
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ kind: "automatic", summary: expect.stringContaining(session.id) });
  });

  it("stops retrying after the escalation limit and asks", async () => {
    const session = executingSession({ idle: false });
    const start = vi.fn(async () => ({ ok: false as const, reason: "Claude is not signed in" }));
    const max = loadPolicy(PROJECT).rules.escalation.maxFailures;
    for (let attempt = 0; attempt < max; attempt += 1) {
      await recoverInterruptedSessions({ start, now: later });
    }
    expect(start).toHaveBeenCalledTimes(max);
    expect(checkEscalation(loadPolicy(PROJECT).rules, "resume", session.id).outcome).toBe("ask");
    expect(listAttentionItems({ status: "open" })).toHaveLength(1);

    const results = await recoverInterruptedSessions({ start, now: later });
    expect(results[0].outcome).toBe("asked");
    expect(start).toHaveBeenCalledTimes(max);
    expect(listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision")).toHaveLength(1);
    expect(listAttentionItems({ status: "open" })[0].decision?.action).toEqual({ type: "resume_session", sessionId: session.id });
  });

  it("forgets earlier attempts once the resumed agent completes a turn", async () => {
    const session = executingSession({ idle: false });
    const start = vi.fn(async () => ({ ok: false as const, reason: "x" }));
    await recoverInterruptedSessions({ start, now: later });
    await recoverInterruptedSessions({ start, now: later });
    noteAgentTurnEnded(session.id, { subtype: "success", text: "ok" });
    expect(checkEscalation(loadPolicy(PROJECT).rules, "resume", session.id).outcome).toBe("auto");
  });
});

describe("the budget check before resuming", () => {
  const admin = { id: "u-admin", role: "admin" as const };
  const started = async () => ({ ok: true as const, runtimeSessionId: "rs", alreadyRunning: false });
  // Both days are over the $1 limit: the estimate alone is $2.
  const nextDay = new Date(later.getTime() + 24 * 60 * 60_000);
  const openQuestions = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");

  function overBudgetSession() {
    setPolicy("balanced", { spend: { dailyUsd: 1, monthlyUsd: 100 } });
    return executingSession({ idle: false });
  }

  async function answer(optionId: string, user: { id: string; role: "admin" | "standard" } = admin) {
    const [question] = openQuestions();
    return answerDecision({ itemId: question.id, user, optionId });
  }

  beforeEach(() => {
    vi.mocked(startAgentInBackground).mockClear();
  });

  it("starts nothing, counts no failure and keeps one open question across days", async () => {
    const session = overBudgetSession();
    const start = vi.fn(started);
    expect(await recoverInterruptedSessions({ start, now: later })).toEqual([{ sessionId: session.id, outcome: "asked" }]);
    expect(await recoverInterruptedSessions({ start, now: nextDay })).toEqual([{ sessionId: session.id, outcome: "asked" }]);
    expect(start).not.toHaveBeenCalled();
    expect(getSessionById(session.id)?.status).toBe("executing");
    expect(failureCount("resume", session.id)).toBe(0);
    expect(openQuestions()).toHaveLength(1);
    expect(openQuestions()[0].decision).toMatchObject({ ruleId: "spend", action: { type: "resume_session", sessionId: session.id } });
  });

  it("leaves the session paused on 'Not now' and asks again only on a later day", async () => {
    const session = overBudgetSession();
    const start = vi.fn(started);
    await recoverInterruptedSessions({ start, now: later });
    await answer("later");
    expect(getSessionById(session.id)?.status).toBe("executing");
    expect(await recoverInterruptedSessions({ start, now: later })).toEqual([{ sessionId: session.id, outcome: "skipped" }]);
    expect(openQuestions()).toHaveLength(0);
    expect(await recoverInterruptedSessions({ start, now: nextDay })).toEqual([{ sessionId: session.id, outcome: "asked" }]);
    expect(openQuestions()).toHaveLength(1);
    expect(start).not.toHaveBeenCalled();
    expect(startAgentInBackground).not.toHaveBeenCalled();
  });

  it("does not ask again the same day when 'Not now' was answered a day after the question", async () => {
    overBudgetSession();
    const start = vi.fn(started);
    await recoverInterruptedSessions({ start, now: later });
    vi.useFakeTimers({ toFake: ["Date"], now: nextDay });
    try {
      await answer("later");
    } finally {
      vi.useRealTimers();
    }
    expect(await recoverInterruptedSessions({ start, now: nextDay })).toEqual(expect.arrayContaining([expect.objectContaining({ outcome: "skipped" })]));
    expect(openQuestions()).toHaveLength(0);
  });

  it("leaves a session alone while its allowed restart is still starting", async () => {
    overBudgetSession();
    await recoverInterruptedSessions({ start: vi.fn(started), now: later });
    let release = () => {};
    vi.mocked(startAgentInBackground).mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ ok: true, runtimeSessionId: "rs", alreadyRunning: false }))));
    const answering = answer("retry");
    await vi.waitFor(() => expect(startAgentInBackground).toHaveBeenCalledTimes(1));
    const start = vi.fn(started);
    expect(await recoverInterruptedSessions({ start, now: later })).toEqual([]);
    expect(openQuestions()).toHaveLength(0);
    release();
    await answering;
    expect(start).not.toHaveBeenCalled();
  });

  it("shows a restart under way to a second copy of the module (Next.js loads modules more than once)", async () => {
    const session = executingSession({ idle: false });
    let release = () => {};
    const start = () => new Promise<Awaited<ReturnType<typeof started>>>((resolve) => (release = () => resolve({ ok: true, runtimeSessionId: "rs", alreadyRunning: false })));
    const running = restartSession(session, { overBudget: false, start });
    vi.resetModules();
    const copy = await import("@/lib/autonomy/recovery");
    expect(copy.restartSession).not.toBe(restartSession);
    expect(copy.isRestarting(session.id)).toBe(true);
    release();
    await running;
    expect(copy.isRestarting(session.id)).toBe(false);
  });

  it("'Allow it' covers one restart, shows the use in the audit list and asks again for the next one", async () => {
    const session = overBudgetSession();
    const start = vi.fn(started);
    await recoverInterruptedSessions({ start, now: later });
    vi.mocked(startAgentInBackground).mockImplementationOnce(started);
    await answer("retry");
    expect(startAgentInBackground).toHaveBeenCalledTimes(1);
    expect(listAutopilotAudit(PROJECT).filter((entry) => entry.summary.includes("over-budget allowance"))).toHaveLength(1);

    expect(await recoverInterruptedSessions({ start, now: later })).toEqual([{ sessionId: session.id, outcome: "asked" }]);
    expect(start).not.toHaveBeenCalled();
    expect(openQuestions()).toHaveLength(1);
  });

  it.each([["unreachable", { hostUnreachable: true }], ["too old", { hostOutdated: true }]])("keeps the allowance when the agent host was %s, because nothing was attempted", async (_why, why) => {
    const session = overBudgetSession();
    await recoverInterruptedSessions({ start: vi.fn(started), now: later });
    vi.mocked(startAgentInBackground).mockImplementationOnce(async () => ({ ok: false, reason: "down", authUnavailable: false, ...why }));
    await answer("retry");
    const start = vi.fn(started);
    expect(await recoverInterruptedSessions({ start, now: later })).toEqual([{ sessionId: session.id, outcome: "resumed" }]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("does not let a person without access to the project allow it", async () => {
    overBudgetSession();
    await recoverInterruptedSessions({ start: vi.fn(started), now: later });
    expect(await answer("retry", { id: "u-nobody", role: "standard" })).toEqual({ ok: false, error: "forbidden" });
    expect(startAgentInBackground).not.toHaveBeenCalled();
    expect(openQuestions()).toHaveLength(1);
  });

  it("stops the session when asked to", async () => {
    const session = overBudgetSession();
    await recoverInterruptedSessions({ start: vi.fn(started), now: later });
    await answer("stop");
    expect(getSessionById(session.id)?.status).toBe("failed");
  });

  it("withdraws the question once the resume fits the budget, or the agent finishes a turn", async () => {
    const first = overBudgetSession();
    await recoverInterruptedSessions({ start: vi.fn(started), now: later });
    setPolicy("balanced", { spend: { dailyUsd: 100, monthlyUsd: 100 } });
    expect(await recoverInterruptedSessions({ start: vi.fn(started), now: later })).toEqual([{ sessionId: first.id, outcome: "resumed" }]);
    expect(openQuestions()).toHaveLength(0);

    setPolicy("balanced", { spend: { dailyUsd: 1, monthlyUsd: 100 } });
    await recoverInterruptedSessions({ start: vi.fn(started), now: later });
    expect(openQuestions()).toHaveLength(1);
    noteAgentTurnEnded(first.id, { subtype: "success", text: "ok" });
    expect(openQuestions()).toHaveLength(0);
  });

  it("does not ask for a session of an allowed batch, until it finishes a turn", async () => {
    const session = overBudgetSession();
    allowSessionOverBudget(session.id);
    noteAgentTurnEnded(session.id, { subtype: "success", text: "ok" });
    expect(hasSpendAllowance(session.id)).toBe(false);

    const other = executingSession({ idle: false });
    allowSessionOverBudget(other.id);
    const start = vi.fn(started);
    expect(await recoverInterruptedSessions({ start, now: later })).toEqual([{ sessionId: other.id, outcome: "resumed" }]);
    expect(openQuestions()).toHaveLength(0);
    expect(hasSpendAllowance(other.id)).toBe(false);
  });

  it("counts the sessions already resumed in the same pass", async () => {
    setPolicy("balanced", { spend: { dailyUsd: 3, monthlyUsd: 100 } });
    executingSession({ idle: false });
    executingSession({ idle: false });
    const start = vi.fn(started);
    const results = await recoverInterruptedSessions({ start, now: later });
    expect(results.map((entry) => entry.outcome).sort()).toEqual(["asked", "resumed"]);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("restart message", () => {
  it("repeats the outstanding integration hand-back instead of only 'continue the approved plan'", async () => {
    const { buildRestartMessage } = await import("@/lib/autonomy/recovery");
    const base = { integrationState: undefined } as unknown as Parameters<typeof buildRestartMessage>[0];
    expect(buildRestartMessage(base)).toBe(RESTART_MESSAGE);
    const handed = { integrationState: { status: "conflict", attempts: 1, message: "Conflicting files: app/page.tsx." } } as unknown as Parameters<typeof buildRestartMessage>[0];
    const message = buildRestartMessage(handed);
    expect(message.startsWith(RESTART_MESSAGE)).toBe(true);
    expect(message).toContain("git merge rf/integration");
    expect(message).toContain("Conflicting files: app/page.tsx.");
  });
});
