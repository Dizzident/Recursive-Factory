import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { getDb } from "@/lib/db/connection";
import { HostClient, HostUnreachable, ProtocolMismatch } from "@/lib/agent-host/client";
import { hostBackoffSnapshot, isHostDraining, mayAttemptHostWork, noteHostDraining, noteHostUnreachable } from "@/lib/agent-host/backoff";
import { reattachHostConversations } from "@/lib/agent-host/links";
import { PROTOCOL_VERSION } from "@/lib/agent-host/protocol";
import { reconcileHost } from "@/lib/agent-host/reconcile";
import { credentialEnvOnly } from "@/lib/agent-host/session-link";
import { drainAgentHost, getAgentHostHealth, resumeAfterUpdate } from "@/lib/agent-host/update";
import { getLogDirectory } from "@/lib/logging/logger";
import { findInterruptedSessions, recoverInterruptedSessions } from "@/lib/autonomy/recovery";
import { startWaitingSessions } from "@/lib/autonomy/dispatcher";
import { noteAgentTurnEnded, noteAgentWorking } from "@/lib/autonomy/turns";
import { failureCount } from "@/lib/autonomy/guards";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { getRuntimeSessionById, listRuntimeSessionsForAppSession, updateRuntimeSession } from "@/lib/claude/runtime-session-repo";
import { hasHostOwnedRuntimeForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { resetClaudeSessionStoreForTests } from "@/lib/claude/session-store";
import { createSession, getSessionById, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { transitionSession } from "@/lib/session-lifecycle";
import { PROJECT, clearBusyProject, executingSession } from "./autonomy-helpers";
import { MOCK_CLAUDE, startTestHost, waitUntil } from "./agent-host-harness";
import type { TestHost } from "./agent-host-harness";
import { makeTempDir } from "./temp";

const authOk = async () => ({ mode: "api_key" as const, env: { ANTHROPIC_API_KEY: "sk-test", SESSION_SECRET: "must-not-travel" } as unknown as NodeJS.ProcessEnv, info: { mode: "api_key" as const } });
const later = new Date(Date.now() + 10 * 60_000);

let log: string;
const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const starts = () => lines().filter((entry) => entry.started);

async function mockHost(): Promise<TestHost> {
  log = join(makeTempDir("rf-app-"), "claude.log");
  return startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), MOCK_CLAUDE_LOG: log, ...(env ?? {}) }) as NodeJS.ProcessEnv });
}
const deps = (host: TestHost) => ({ resolveAuth: authOk, client: host.client, claudeBinary: MOCK_CLAUDE });
const turnText = (sessionId: string) => getSessionById(sessionId)?.agentTurn;

beforeEach(() => {
  clearBusyProject();
});

describe("web restart survival", () => {
  it("keeps the conversation running while the app's state is gone, and the app catches up from its cursor", async () => {
    const host = await mockHost();
    const session = executingSession({ idle: false });
    const started = await startAgentInBackground({ sessionId: session.id }, deps(host));
    expect(started).toMatchObject({ ok: true, alreadyRunning: false });
    await waitUntil(() => turnText(session.id)?.state === "idle", 5000, "the first turn to be recorded");
    const runtimeSessionId = started.ok ? started.runtimeSessionId : "";
    const firstClaudeSessionId = getRuntimeSessionById(runtimeSessionId)?.claudeSessionId;
    expect(getRuntimeSessionById(runtimeSessionId)).toMatchObject({ hostOwned: true, hostState: "idle" });
    const cursorBefore = getRuntimeSessionById(runtimeSessionId)!.hostLastOffset;
    expect(cursorBefore).toBeGreaterThan(0);

    // The web process restarts: every in-memory link is gone. Nothing may signal the host's process.
    resetClaudeSessionStoreForTests();
    expect(starts()).toHaveLength(1);
    expect(hasLiveRuntimeForAppSession(session.id)).toBe(true);

    // While the app is away the agent keeps working (a message from another source reaches it through the host).
    await host.client.request({ op: "send", runtimeSessionId, text: "work while the app is down" });
    await waitUntil(async () => (await host.client.status(runtimeSessionId)).sessions[0]!.nextOffset >= cursorBefore + 3, 5000, "output while the app is away");
    expect(getRuntimeSessionById(runtimeSessionId)!.hostLastOffset).toBe(cursorBefore);

    // The app is back: it follows the conversation again from the stored cursor and records what it missed.
    await expect(reattachHostConversations(host.client)).resolves.toEqual({ followed: 1, lost: 0 });
    const nextOffset = (await host.client.status(runtimeSessionId)).sessions[0]!.nextOffset;
    await waitUntil(() => getRuntimeSessionById(runtimeSessionId)!.hostLastOffset === nextOffset, 5000, "the cursor to catch up");
    expect(turnText(session.id)).toMatchObject({ state: "idle", subtype: "success" });

    // The same conversation continues: same process, same Claude conversation, no second start.
    const again = await startAgentInBackground({ sessionId: session.id, message: "and one more thing" }, deps(host));
    expect(again).toMatchObject({ ok: true, alreadyRunning: true });
    // The message comes first; the related-work section follows it (git is mocked here, so it says what was not read).
    await waitUntil(() => lines().some((entry) => entry.stdin?.startsWith("and one more thing\n\n## Related work\n")), 5000, "the follow-up at the process");
    expect(starts()).toHaveLength(1);
    expect(getRuntimeSessionById(runtimeSessionId)?.claudeSessionId).toBe(firstClaudeSessionId);

    // A reconnecting browser sees the whole conversation from offset 0.
    const replayed: number[] = [];
    const subscription = host.client.subscribe(runtimeSessionId, 0, { onEvent: (offset) => replayed.push(offset) });
    await subscription.ready;
    await waitUntil(async () => replayed.length >= (await host.client.status(runtimeSessionId)).sessions[0]!.nextOffset, 3000, "the replay");
    subscription.close();
    expect(replayed).toEqual(replayed.map((_, index) => index));
  });

  it("tells the agent the same denied commands the CLI is started with, custom rules included", async () => {
    const host = await mockHost();
    const session = executingSession({ idle: false });
    await startAgentInBackground({ sessionId: session.id }, { ...deps(host), disallowedTools: ["Bash(curl *)"] });
    await waitUntil(() => lines().some((entry) => entry.stdin), 5000, "the prompt at the process");

    const args: string[] = starts()[0]!.args;
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe("Bash(rm *),Bash(sudo *),Bash(npm run smoke:reviewer-schemas *),Bash(node *smoke-reviewer-schemas.mjs*),Bash(node *isolation-smoke.js*),Bash(bash *smoke-in-container.sh*),Bash(curl *)");
    expect(lines().find((entry) => entry.stdin)!.stdin).toContain("These are denied in this session: `rm`, `sudo`, `Bash(npm run smoke:reviewer-schemas *)`, `Bash(node *smoke-reviewer-schemas.mjs*)`, `Bash(node *isolation-smoke.js*)`, `Bash(bash *smoke-in-container.sh*)`, `curl`.");
  });

  it("the host receives credentials only, never the app's secrets", async () => {
    expect(credentialEnvOnly({ ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t", SESSION_SECRET: "s", APP_ENCRYPTION_KEY: "e", RF_DB_PATH: "/x", PATH: "/bin" } as unknown as NodeJS.ProcessEnv)).toEqual({ ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t" });
    const host = await mockHost();
    const session = executingSession({ idle: false });
    let received: Record<string, string> | undefined;
    const original = host.client.request.bind(host.client);
    vi.spyOn(host.client, "request").mockImplementation(((request: { op: string; env?: Record<string, string> }, options?: unknown) => {
      if (request.op === "start") {
        received = request.env;
      }
      return original(request as never, options as never);
    }) as never);
    await startAgentInBackground({ sessionId: session.id }, deps(host));
    expect(received).toEqual({ ANTHROPIC_API_KEY: "sk-test" });
  });

  it("never writes credentials into the logs (request lifecycle logs carry ids and outcomes only)", async () => {
    const host = await mockHost();
    const session = executingSession({ idle: false });
    const result = await startAgentInBackground({ sessionId: session.id }, { ...deps(host), resolveAuth: async () => ({ mode: "api_key" as const, env: { ANTHROPIC_API_KEY: "sk-ant-api03-LOGLEAKCHECK0123456789" } as unknown as NodeJS.ProcessEnv, info: { mode: "api_key" as const } }) });
    expect(result.ok).toBe(true);
    await waitUntil(() => turnText(session.id)?.state === "idle", 5000, "the turn");
    await new Promise((resolve) => setTimeout(resolve, 400));
    const dir = getLogDirectory();
    const text = readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
    expect(text).toContain("agent-host:start");
    expect(text).not.toContain("LOGLEAKCHECK");
  });

  it("Mark Completed ends the conversation's process in the host", async () => {
    const host = await mockHost();
    const session = executingSession({ idle: false });
    const started = await startAgentInBackground({ sessionId: session.id }, deps(host));
    const runtimeSessionId = started.ok ? started.runtimeSessionId : "";
    await waitUntil(() => turnText(session.id)?.state === "idle", 5000, "the turn");
    transitionSession(session.id, "completed");
    await waitUntil(async () => (await host.client.status(runtimeSessionId)).sessions[0]!.state === "exited", 5000, "the process to stop");
    await waitUntil(() => getRuntimeSessionById(runtimeSessionId)?.hostState === "exited", 5000, "the app to see it");
    expect(hasLiveRuntimeForAppSession(session.id)).toBe(false);
  });
});

describe("agent host unreachable", () => {
  const missing = () => new HostClient({ socketPath: join(makeTempDir("rf-gone-"), "none.sock"), connectTimeoutMs: 300 });

  it("starting reports it plainly, notes the backoff and creates no process", async () => {
    const session = executingSession({ idle: false });
    const result = await startAgentInBackground({ sessionId: session.id }, { resolveAuth: authOk, client: missing() });
    expect(result).toMatchObject({ ok: false, hostUnreachable: true, reason: expect.stringContaining("agent host") });
    expect(mayAttemptHostWork()).toBe(false);
    expect(hostBackoffSnapshot().failures).toBe(1);
  });

  it("the autopilot waits out the backoff and does not count the wait as a failed resume", async () => {
    const session = executingSession({ idle: false });
    const start = vi.fn(async () => ({ ok: false as const, reason: "The agent host is not running", hostUnreachable: true }));
    const first = await recoverInterruptedSessions({ start, now: later });
    expect(first).toEqual([{ sessionId: session.id, outcome: "skipped" }]);
    expect(failureCount("resume", session.id)).toBe(0);
    // While the backoff window is open, nothing is even tried.
    noteHostUnreachable();
    start.mockClear();
    expect(await recoverInterruptedSessions({ start })).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    expect(await startWaitingSessions()).toEqual([]);
  });

  it("backs off exponentially: 1, 2, 4 ... minutes up to 15", () => {
    const delays = [0, 1, 2, 3, 4, 5, 6].map(() => noteHostUnreachable(1000));
    expect(delays).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000]);
  });

  it("a host that speaks another protocol version is a mismatch, not an outage", async () => {
    const dir = makeTempDir("rf-v2-");
    const socketPath = join(dir, "v2.sock");
    const server = createServer((socket) => {
      socket.on("data", () => socket.write(`${JSON.stringify({ v: PROTOCOL_VERSION + 1, id: "x", ok: true, result: {} })}\n`));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const client = new HostClient({ socketPath });
      await expect(client.hello()).rejects.toBeInstanceOf(ProtocolMismatch);
      await expect(client.hello()).rejects.not.toBeInstanceOf(HostUnreachable);
      expect(await getAgentHostHealth({ client })).toMatchObject({ state: "protocol_mismatch", reachable: true });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("health says unreachable with the reason, and ok with version, protocol, uptime and counts", async () => {
    expect(await getAgentHostHealth({ client: missing() })).toMatchObject({ state: "unreachable", reachable: false, error: expect.stringContaining("not running") });
    const host = await mockHost();
    const session = executingSession({ idle: false });
    await startAgentInBackground({ sessionId: session.id }, deps(host));
    const health = await getAgentHostHealth({ client: host.client });
    expect(health).toMatchObject({ state: "ok", reachable: true, hostVersion: "test-1", hostProtocol: PROTOCOL_VERSION, appProtocol: PROTOCOL_VERSION });
    expect(health.running + health.idle).toBe(1);
  });
});

describe("recovery and the host (section 27)", () => {
  async function conversationInHost() {
    const host = await mockHost();
    const session = executingSession({ idle: false });
    const started = await startAgentInBackground({ sessionId: session.id }, deps(host));
    const runtimeSessionId = started.ok ? started.runtimeSessionId : "";
    await waitUntil(() => turnText(session.id)?.state === "idle", 5000, "the first turn");
    return { host, session, runtimeSessionId };
  }

  /** A conversation the drain paused during a turn the app saw no end of (the CLI was stopped before its result). */
  async function pausedDuringATurn() {
    const conversation = await conversationInHost();
    const { host, session, runtimeSessionId } = conversation;
    await host.client.request({ op: "send", runtimeSessionId, text: "more work SLOW:400" });
    await waitUntil(async () => (await host.client.status(runtimeSessionId)).sessions[0]!.state === "running", 5000, "the turn to run");
    const summary = await drainAgentHost({ client: host.client, timeoutMs: 3000 });
    await waitUntil(() => getRuntimeSessionById(runtimeSessionId)?.hostState === "paused" && turnText(session.id)?.state === "idle", 5000, "the app to see the pause");
    noteAgentWorking(session.id);
    return { ...conversation, summary };
  }

  it("a drain leaves an idle conversation that waits for a person alone, and reconcile tells it nothing", async () => {
    const { host, session, runtimeSessionId } = await conversationInHost();
    const summary = await drainAgentHost({ client: host.client, timeoutMs: 3000 });
    expect(summary).toMatchObject({ paused: [], failed: [] });
    expect((await host.client.status(runtimeSessionId)).sessions[0]!.state).toBe("idle");
    const updated = await host.restart({ hostVersion: "test-2" });
    const resolveEnv = vi.fn(async () => ({}));
    expect((await reconcileHost({ client: updated.client, resolveEnv })).resumed).toEqual([]);
    expect(resolveEnv).not.toHaveBeenCalled();
    expect(starts()).toHaveLength(1);
    // Nothing takes it for interrupted work either, and its finished turn is as it was.
    expect(findInterruptedSessions(later).map((entry) => entry.id)).not.toContain(session.id);
    expect(turnText(session.id)).toMatchObject({ state: "idle", subtype: "success" });
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("does not resume a paused conversation whose turn ended by itself; it is stopped and can go on later", async () => {
    const { host, session, runtimeSessionId } = await conversationInHost();
    // As a host from before this rule leaves an idle conversation.
    await host.client.request({ op: "pause", runtimeSessionId, reason: "drain" });
    const nextOffset = (await host.client.status(runtimeSessionId)).sessions[0]!.nextOffset;
    await waitUntil(() => getRuntimeSessionById(runtimeSessionId)!.hostLastOffset === nextOffset, 5000, "the app to see everything");
    const resolveEnv = vi.fn(async () => ({}));
    expect((await reconcileHost({ client: host.client, resolveEnv })).resumed).toEqual([]);
    expect(resolveEnv).not.toHaveBeenCalled();
    expect((await host.client.status(runtimeSessionId)).sessions[0]!.state).toBe("exited");
    expect(turnText(session.id)).toMatchObject({ state: "idle", subtype: "success" });
    expect(await startAgentInBackground({ sessionId: session.id, message: "a person's note" }, deps(host))).toMatchObject({ ok: true });
    await waitUntil(() => lines().some((entry) => entry.stdin?.startsWith("a person's note")), 5000, "the note at the process");
  });

  it("resumes a paused conversation whose turn the drain cut off, although the app recorded all of it", async () => {
    const { host, session, runtimeSessionId } = await conversationInHost();
    await host.client.request({ op: "pause", runtimeSessionId, reason: "drain" });
    const nextOffset = (await host.client.status(runtimeSessionId)).sessions[0]!.nextOffset;
    await waitUntil(() => getRuntimeSessionById(runtimeSessionId)!.hostLastOffset === nextOffset, 5000, "the app to see everything");
    noteAgentTurnEnded(session.id, { subtype: "error_during_execution" });
    expect(turnText(session.id)).toMatchObject({ state: "idle", subtype: "error_during_execution" });
    expect((await reconcileHost({ client: host.client, resolveEnv: async () => ({}) })).resumed).toEqual([runtimeSessionId]);
  });

  it("resumes a paused conversation when the app has not recorded all of it yet", async () => {
    const { host, runtimeSessionId } = await conversationInHost();
    await host.client.request({ op: "pause", runtimeSessionId, reason: "drain" });
    const nextOffset = (await host.client.status(runtimeSessionId)).sessions[0]!.nextOffset;
    await waitUntil(() => getRuntimeSessionById(runtimeSessionId)!.hostLastOffset === nextOffset, 5000, "the app to see everything");
    updateRuntimeSession(runtimeSessionId, { hostLastOffset: nextOffset - 1 });
    expect((await reconcileHost({ client: host.client, resolveEnv: async () => ({}) })).resumed).toEqual([runtimeSessionId]);
  });

  it("refuses a message for a paused conversation instead of reporting it sent, and knows that the host is being updated", async () => {
    const { host, session } = await pausedDuringATurn();
    try {
      expect(await startAgentInBackground({ sessionId: session.id, message: "a person's note" }, deps(host))).toMatchObject({ ok: false, reason: expect.stringContaining("is updated") });
      // Without a message there is nothing to lose: the update resumes it.
      expect(await startAgentInBackground({ sessionId: session.id }, deps(host))).toMatchObject({ ok: true });
      noteHostDraining(false);
      await reconcileHost({ client: host.client, resolveEnv: async () => ({}) });
      expect(isHostDraining()).toBe(true);
      await resumeAfterUpdate({ client: host.client, deps: { resolveEnv: async () => ({}) } });
      expect(isHostDraining()).toBe(false);
      expect(lines().some((entry) => entry.stdin?.startsWith("a person's note"))).toBe(false);
    } finally {
      noteHostDraining(false);
    }
  });

  it("does not treat a conversation the host runs as interrupted", async () => {
    const { session } = await conversationInHost();
    expect(hasHostOwnedRuntimeForAppSession(session.id)).toBe(true);
    expect(findInterruptedSessions(later).map((entry) => entry.id)).not.toContain(session.id);
  });

  it("does not resume a conversation the host paused for an update (the update flow does)", async () => {
    const { session, runtimeSessionId } = await pausedDuringATurn();
    expect(getRuntimeSessionById(runtimeSessionId)?.pausedAt).toBeTruthy();
    expect(hasLiveRuntimeForAppSession(session.id)).toBe(false);
    expect(hasHostOwnedRuntimeForAppSession(session.id)).toBe(true);
    expect(findInterruptedSessions(later).map((entry) => entry.id)).not.toContain(session.id);
    const start = vi.fn();
    await recoverInterruptedSessions({ start: start as never, now: later });
    expect(start).not.toHaveBeenCalled();
  });

  it("does resume one the host lost (a host crash): reconcile marks it exited and recovery picks it up", async () => {
    const { host, session, runtimeSessionId } = await conversationInHost();
    await host.host.killAllProcessesForTests();
    // The host's state file is gone with its container: the new host knows nothing about the conversation.
    const fresh = await startTestHost({ socketPath: join(makeTempDir("rf-fresh-"), "run", "h.sock") });
    const result = await reconcileHost({ client: fresh.client });
    expect(result.markedExited).toEqual([runtimeSessionId]);
    expect(hasLiveRuntimeForAppSession(session.id)).toBe(false);
    expect(hasHostOwnedRuntimeForAppSession(session.id)).toBe(false);
    // The agent was in the middle of a turn when the host died (not sitting idle after a finished one).
    noteAgentWorking(session.id);
    expect(findInterruptedSessions(later).map((entry) => entry.id)).toContain(session.id);
  });

  it("drain, host replaced, resume: the conversation continues with --resume and the continuation, once", async () => {
    const { host, session, runtimeSessionId, summary } = await pausedDuringATurn();
    const claudeSessionId = getRuntimeSessionById(runtimeSessionId)!.claudeSessionId;
    expect(summary.paused).toEqual([runtimeSessionId]);

    // While the host drains, reconcile does not resume anything.
    const whileDraining = await reconcileHost({ client: host.client, resolveEnv: async () => ({}) });
    expect(whileDraining.resumed).toEqual([]);

    const updated = await host.restart({ hostVersion: "test-2", buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), MOCK_CLAUDE_LOG: log, ...(env ?? {}) }) as NodeJS.ProcessEnv });
    const resolveEnv = vi.fn(async () => ({}));
    // Two reconcile passes at the same time resume it exactly once.
    const [a, b] = await Promise.all([reconcileHost({ client: updated.client, resolveEnv }), reconcileHost({ client: updated.client, resolveEnv })]);
    expect(a).toBe(b);
    expect(a.resumed).toEqual([runtimeSessionId]);
    expect(resolveEnv).toHaveBeenCalledTimes(1);
    // A later pass finds nothing paused.
    expect((await reconcileHost({ client: updated.client, resolveEnv })).resumed).toEqual([]);

    await waitUntil(() => starts().length === 2, 5000, "the second process");
    const second = starts()[1];
    expect(second.args[second.args.indexOf("--resume") + 1]).toBe(claudeSessionId);
    // The process logs its start before the message it was started with.
    const messages = () => lines().filter((entry) => entry.stdin !== undefined).map((entry) => entry.stdin as string);
    await waitUntil(() => messages().length === 3, 5000, "the continuation at the second process");
    const sent = messages();
    expect(sent.filter((text) => text.includes("Approved plan"))).toHaveLength(1);
    expect(sent[sent.length - 1]).toMatch(/git status/);
    await waitUntil(() => getRuntimeSessionById(runtimeSessionId)?.hostState === "idle", 5000, "the app to see it running again");
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("does not resume a conversation whose project was deleted while its login was being read", async () => {
    const { host, session, runtimeSessionId } = await pausedDuringATurn();
    const updated = await host.restart({ hostVersion: "test-2" });
    const resolveEnv = vi.fn(async () => {
      getDb().prepare("DELETE FROM records WHERE type = 'project' AND id = ?").run(session.projectId);
      return {};
    });
    const result = await reconcileHost({ client: updated.client, resolveEnv });
    expect(resolveEnv).toHaveBeenCalledTimes(1);
    expect(result.resumed).not.toContain(runtimeSessionId);
  });

  it("resumeAfterUpdate cancels a drain on a host that was not replaced", async () => {
    const { host, runtimeSessionId } = await pausedDuringATurn();
    const resumed = await resumeAfterUpdate({ client: host.client, deps: { resolveEnv: async () => ({}) } });
    expect(resumed.resumed).toEqual([runtimeSessionId]);
    expect((await host.client.hello()).draining).toBe(false);
  });

  it("does not resume a paused conversation whose session was finished meanwhile; it is stopped", async () => {
    const { host, session, runtimeSessionId } = await pausedDuringATurn();
    await host.client.request({ op: "undrain" });
    transitionSessionStatus(session.id, "failed", { errorSummary: "gave up" });
    const result = await reconcileHost({ client: host.client, resolveEnv: async () => ({}) });
    expect(result.resumed).toEqual([]);
    expect((await host.client.status(runtimeSessionId)).sessions[0]!.state).toBe("exited");
  });
});

describe("schema v9 columns", () => {
  it("existing runtime sessions are not host-owned until the host reports them", async () => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "x" });
    setSessionPlan(session.id, "Steps:\n1. x");
    expect(listRuntimeSessionsForAppSession(session.id)).toEqual([]);
    const host = await mockHost();
    const executing = executingSession({ idle: false });
    const started = await startAgentInBackground({ sessionId: executing.id }, deps(host));
    const row = getRuntimeSessionById(started.ok ? started.runtimeSessionId : "")!;
    expect(row).toMatchObject({ hostOwned: true, hostLastOffset: expect.any(Number) });
    updateRuntimeSession(row.runtimeSessionId, { hostOwned: false, hostState: null });
    expect(getRuntimeSessionById(row.runtimeSessionId)).toMatchObject({ hostOwned: false, hostState: undefined });
  });
});
