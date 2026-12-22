import { startTestHost } from "./agent-host-harness";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { findLiveRuntimeTabForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { findInterruptedSessions, recoverInterruptedSessions, RESTART_MESSAGE } from "@/lib/autonomy/recovery";
import { noteAgentTurnEnded } from "@/lib/autonomy/turns";
import { checkEscalation } from "@/lib/autonomy/guards";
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
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Add a toggle" });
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
