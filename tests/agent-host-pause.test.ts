import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { HostClient } from "@/lib/agent-host/client";
import type { HostSessionInfo } from "@/lib/agent-host/protocol";
import { CONTINUATION_MESSAGE } from "@/lib/agent-host/protocol";
import type { ClaudeEvent } from "@/lib/claude/types";
import { resolveRuntimeSessionSnapshotDir } from "@/lib/claude/runtime-session-log";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { MOCK_CLAUDE, startTestHost, waitUntil } from "./agent-host-harness";
import { makeTempDir } from "./temp";

let counter = 0;
function conversation() {
  counter += 1;
  const runtimeSessionId = `rt-pause-${process.pid}-${counter}`;
  const dir = makeTempDir("rf-pause-");
  return { runtimeSessionId, snapshotDir: resolveRuntimeSessionSnapshotDir(resolveRuntimeDataRoot(), runtimeSessionId), log: join(dir, "claude.log"), cwd: dir };
}
type Conversation = ReturnType<typeof conversation>;

function startRequest(c: Conversation, message = "EXECUTION PROMPT", extra: Record<string, unknown> = {}) {
  return {
    op: "start" as const,
    runtimeSessionId: c.runtimeSessionId,
    appSessionId: "s-1201",
    projectId: "p-recursive-core",
    cwd: c.cwd,
    snapshotDir: c.snapshotDir,
    options: { claudeBinary: MOCK_CLAUDE },
    messageKind: "execution" as const,
    message,
    env: { MOCK_CLAUDE_LOG: c.log },
    ...extra
  };
}

const logLines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const stateOf = async (client: HostClient, id: string) => (await client.status(id)).sessions[0]!;
async function events(client: HostClient, id: string): Promise<ClaudeEvent[]> {
  const list: ClaudeEvent[] = [];
  const sub = client.subscribe(id, 0, { onEvent: (_o, _a, event) => list.push(event) });
  await sub.ready;
  await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  sub.close();
  return list;
}

describe("pause", () => {
  it("waits for the end of the running turn, records the Claude session id and stops the process", async () => {
    const host = await startTestHost({ pauseTimeoutMs: 5000 });
    const c = conversation();
    await host.client.request(startRequest(c, "work SLOW:400"));
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "running", 3000, "the turn to be running");
    const startedAt = Date.now();
    const paused = await host.client.request<HostSessionInfo>({ op: "pause", runtimeSessionId: c.runtimeSessionId, reason: "manual" });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
    expect(paused).toMatchObject({ state: "paused", pauseReason: "manual", claudeSessionId: expect.stringMatching(/^mock-/) });
    expect(paused.pausedAt).toBeTruthy();
    const log = await events(host.client, c.runtimeSessionId);
    // The turn finished (a result) before the pause notice: nothing was cut off.
    const resultAt = log.findIndex((event) => event.type === "result");
    const pausedAt = log.findIndex((event) => event.type === "notice" && event.code === "paused");
    expect(resultAt).toBeGreaterThan(-1);
    expect(pausedAt).toBeGreaterThan(resultAt);
    expect(log.some((event) => event.type === "notice" && event.code === "interrupted")).toBe(false);
  });

  it("pauses an idle conversation at once", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "idle", 3000, "idle");
    const paused = await host.client.request<HostSessionInfo>({ op: "pause", runtimeSessionId: c.runtimeSessionId });
    expect(paused.state).toBe("paused");
  });

  it("interrupts a turn that does not finish within the timeout, then pauses", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c, "STUCK forever"));
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "running", 3000, "running");
    const paused = await host.client.request<HostSessionInfo>({ op: "pause", runtimeSessionId: c.runtimeSessionId, timeoutMs: 150 });
    expect(paused.state).toBe("paused");
    expect(logLines(c.log).some((entry) => entry.interrupt)).toBe(true);
    const log = await events(host.client, c.runtimeSessionId);
    expect(log.some((event) => event.type === "notice" && event.code === "interrupted")).toBe(true);
    expect(log.some((event) => event.type === "notice" && event.code === "paused")).toBe(true);
  });

  it("stops a process that ignores the interrupt and says the conversation cannot be resumed (no conversation id)", async () => {
    const host = await startTestHost({ interruptGraceMs: 150 });
    const c = conversation();
    // This process never answers: no init, no conversation id, no result. The interrupt does nothing.
    await host.client.request(startRequest(c, "x", { options: { claudeBinary: join(__dirname, "fixtures", "mock-silent.mjs") } }));
    await expect(host.client.request({ op: "pause", runtimeSessionId: c.runtimeSessionId, timeoutMs: 100 })).rejects.toMatchObject({ hostCode: "pause_failed" });
    expect((await stateOf(host.client, c.runtimeSessionId)).state).toBe("exited");
  });

  it("refuses new messages while it is being paused", async () => {
    const host = await startTestHost({ pauseTimeoutMs: 5000 });
    const c = conversation();
    await host.client.request(startRequest(c, "work SLOW:500"));
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "running", 3000, "running");
    const pausing = host.client.request({ op: "pause", runtimeSessionId: c.runtimeSessionId });
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    await expect(host.client.request({ op: "send", runtimeSessionId: c.runtimeSessionId, text: "late" })).rejects.toMatchObject({ hostCode: "draining" });
    await pausing;
  });
});

describe("resume", () => {
  it("restarts with --resume <claude session id> in the same worktree and sends only a short continuation", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c, "THE LONG EXECUTION PROMPT"));
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "idle", 3000, "idle");
    const paused = await host.client.request<HostSessionInfo>({ op: "pause", runtimeSessionId: c.runtimeSessionId });
    await host.client.request({ op: "resume", runtimeSessionId: c.runtimeSessionId, env: { MOCK_CLAUDE_LOG: c.log } });
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "idle", 3000, "idle again");
    const lines = logLines(c.log);
    const starts = lines.filter((entry) => entry.started);
    expect(starts).toHaveLength(2);
    expect(starts[1].args[starts[1].args.indexOf("--resume") + 1]).toBe(paused.claudeSessionId);
    expect(starts[1].cwd).toBe(c.cwd);
    const stdin = lines.filter((entry) => entry.stdin !== undefined).map((entry) => entry.stdin as string);
    expect(stdin[0]).toBe("THE LONG EXECUTION PROMPT");
    expect(stdin[1]).toBe(CONTINUATION_MESSAGE);
    expect(stdin.filter((text) => text.includes("THE LONG EXECUTION PROMPT"))).toHaveLength(1);
    expect(CONTINUATION_MESSAGE).toMatch(/git status/);
  });

  it("keeps the event numbering and the cost going across a resume", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c, "go", { env: { MOCK_CLAUDE_LOG: c.log, MOCK_CLAUDE_COST: "0.3" } }));
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "idle", 3000, "idle");
    await host.client.request({ op: "pause", runtimeSessionId: c.runtimeSessionId });
    await host.client.request({ op: "resume", runtimeSessionId: c.runtimeSessionId, env: { MOCK_CLAUDE_LOG: c.log, MOCK_CLAUDE_COST: "0.3" } });
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).costUsd > 0.35, 3000, "the second turn's cost");
    const info = await stateOf(host.client, c.runtimeSessionId);
    expect(info.costUsd).toBeCloseTo(0.6);
    const sub: number[] = [];
    const subscription = host.client.subscribe(c.runtimeSessionId, 0, { onEvent: (offset) => sub.push(offset) });
    await subscription.ready;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    subscription.close();
    expect(sub).toEqual(sub.map((_, index) => index));
  });

  it("never accepts the execution prompt for a conversation that already exists", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "idle", 3000, "idle");
    await host.client.request({ op: "stop", runtimeSessionId: c.runtimeSessionId });
    const claudeSessionId = (await stateOf(host.client, c.runtimeSessionId)).claudeSessionId;
    await expect(host.client.request(startRequest(c, "EXECUTION PROMPT AGAIN"))).rejects.toMatchObject({ hostCode: "execution_prompt_refused" });
    await expect(host.client.request(startRequest(c, "EXECUTION PROMPT AGAIN", { options: { claudeBinary: MOCK_CLAUDE, resumeSessionId: claudeSessionId } }))).rejects.toMatchObject({ hostCode: "execution_prompt_refused" });
    // A continuation into the existing conversation is fine.
    await host.client.request(startRequest(c, "short follow-up", { messageKind: "continuation" }));
    await waitUntil(() => logLines(c.log).some((entry) => entry.stdin === "short follow-up"), 3000, "the follow-up");
    expect(logLines(c.log).filter((entry) => entry.stdin === "EXECUTION PROMPT AGAIN")).toHaveLength(0);
  });

  it("refuses to resume what is not paused or has no conversation id", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    await expect(host.client.request({ op: "resume", runtimeSessionId: c.runtimeSessionId })).rejects.toMatchObject({ hostCode: "already_running" });
  });
});

describe("drain and host update", () => {
  it("stops accepting work, pauses the running turns at their end, leaves idle conversations alone and keeps the pause set across a host restart", async () => {
    const host = await startTestHost({ pauseTimeoutMs: 15_000 });
    const [a, b, idle] = [conversation(), conversation(), conversation()];
    await host.client.request(startRequest(idle));
    await waitUntil(async () => (await stateOf(host.client, idle.runtimeSessionId)).state === "idle", 15_000, "idle");
    // Started last and slow enough that both still run when the drain is asked for.
    await host.client.request(startRequest(a, "a SLOW:2500"));
    await host.client.request(startRequest(b, "b SLOW:2000"));
    const summary = await host.client.request<{ paused: string[]; failed: unknown[]; info: { draining: boolean } }>({ op: "drain", timeoutMs: 15_000 });
    expect(summary.paused.sort()).toEqual([a.runtimeSessionId, b.runtimeSessionId].sort());
    expect(summary.failed).toEqual([]);
    expect(summary.info.draining).toBe(true);
    for (const c of [a, b]) {
      expect(await stateOf(host.client, c.runtimeSessionId)).toMatchObject({ state: "paused", pauseReason: "drain" });
    }
    // The idle one keeps its process and is told nothing; no turn can begin in it while the host drains.
    expect(await stateOf(host.client, idle.runtimeSessionId)).toMatchObject({ state: "idle" });
    await expect(host.client.request({ op: "send", runtimeSessionId: idle.runtimeSessionId, text: "late" })).rejects.toMatchObject({ hostCode: "draining" });
    // New work and resumes are refused while draining.
    await expect(host.client.request(startRequest(conversation()))).rejects.toMatchObject({ hostCode: "draining" });
    await expect(host.client.request({ op: "resume", runtimeSessionId: a.runtimeSessionId })).rejects.toMatchObject({ hostCode: "draining" });

    // The host is replaced: the new one starts from the state file, not draining, with what was paused still paused. The
    // process of the idle one ended with the old host; a later message starts it again.
    const updated = await host.restart({ hostVersion: "test-2" });
    const hello = await updated.client.hello();
    expect(hello).toMatchObject({ hostVersion: "test-2", draining: false, sessions: { paused: 2, exited: 1 } });
    const status = await updated.client.status();
    const pausedNow = status.sessions.filter((info) => info.state === "paused");
    expect(pausedNow.map((info) => info.runtimeSessionId).sort()).toEqual([a.runtimeSessionId, b.runtimeSessionId].sort());
    expect(pausedNow.every((info) => info.pauseReason === "drain" && info.claudeSessionId)).toBe(true);

    // ... and they continue with --resume.
    for (const c of [a, b]) {
      await updated.client.request({ op: "resume", runtimeSessionId: c.runtimeSessionId, env: { MOCK_CLAUDE_LOG: c.log } });
    }
    await waitUntil(async () => (await updated.client.status()).sessions.filter((info) => info.state === "idle").length === 2, 5000, "both conversations to continue");
    for (const c of [a, b]) {
      expect(logLines(c.log).filter((entry) => entry.started)).toHaveLength(2);
    }
    expect(logLines(idle.log).filter((entry) => entry.started)).toHaveLength(1);
    await updated.client.request(startRequest(idle, "carry on", { messageKind: "continuation" }));
    await waitUntil(() => logLines(idle.log).some((entry) => entry.stdin === "carry on"), 3000, "the idle one to go on with a message");
  });

  it("can cancel a drain on the same host", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c, "work SLOW:300"));
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "running", 3000, "running");
    await host.client.request({ op: "drain", timeoutMs: 2000 });
    await host.client.request({ op: "undrain" });
    expect((await host.client.hello()).draining).toBe(false);
    await host.client.request({ op: "resume", runtimeSessionId: c.runtimeSessionId, env: { MOCK_CLAUDE_LOG: c.log } });
    await waitUntil(async () => (await stateOf(host.client, c.runtimeSessionId)).state === "idle", 3000, "idle again");
  });
});

describe("host crash", () => {
  it("keeps what was paused and marks what was running as exited (the app's recovery resumes those)", async () => {
    const host = await startTestHost();
    const [paused, running] = [conversation(), conversation()];
    await host.client.request(startRequest(paused));
    await host.client.request(startRequest(running, "keep going STUCK"));
    await waitUntil(async () => (await stateOf(host.client, paused.runtimeSessionId)).state === "idle", 3000, "idle");
    await host.client.request({ op: "pause", runtimeSessionId: paused.runtimeSessionId, reason: "drain" });
    await waitUntil(async () => (await stateOf(host.client, running.runtimeSessionId)).state === "running", 3000, "running");

    // A crash: the processes die with the host, nothing is saved on the way out.
    await host.host.killAllProcessesForTests();
    const rebooted = await host.restart();
    const status = await rebooted.client.status();
    const byId = new Map(status.sessions.map((info) => [info.runtimeSessionId, info]));
    expect(byId.get(paused.runtimeSessionId)).toMatchObject({ state: "paused", pauseReason: "drain" });
    expect(byId.get(running.runtimeSessionId)).toMatchObject({ state: "exited", exitReason: "host_restarted" });
    const log = await events(rebooted.client, running.runtimeSessionId);
    expect(log.some((event) => event.type === "notice" && event.code === "host_restarted")).toBe(true);
    // A conversation that was running can still be continued through start with its Claude session id.
    await rebooted.client.request(startRequest(running, "carry on", { messageKind: "continuation", env: { MOCK_CLAUDE_LOG: running.log } }));
    await waitUntil(() => logLines(running.log).some((entry) => entry.stdin === "carry on"), 3000, "the continuation");
    const second = logLines(running.log).filter((entry) => entry.started)[1];
    expect(second.args).toContain("--resume");
  });
});
