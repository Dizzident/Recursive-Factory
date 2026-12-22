import { existsSync, mkdtempSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { HostRequestError } from "@/lib/agent-host/client";
import type { HostClient } from "@/lib/agent-host/client";
import type { HostSessionInfo } from "@/lib/agent-host/protocol";
import type { ClaudeEvent } from "@/lib/claude/types";
import { appendRuntimeEvent, resolveRuntimeSessionSnapshotDir } from "@/lib/claude/runtime-session-log";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { MOCK_CLAUDE, startTestHost, isolateTempDir, waitUntil } from "./agent-host-harness";

isolateTempDir();

let counter = 0;
function conversation() {
  counter += 1;
  const runtimeSessionId = `rt-core-${process.pid}-${counter}`;
  const dir = mkdtempSync(join(tmpdir(), "rf-core-"));
  return {
    runtimeSessionId,
    snapshotDir: resolveRuntimeSessionSnapshotDir(resolveRuntimeDataRoot(), runtimeSessionId),
    log: join(dir, "claude.log"),
    cwd: dir
  };
}

function startRequest(c: ReturnType<typeof conversation>, extra: Record<string, unknown> = {}) {
  return {
    op: "start" as const,
    runtimeSessionId: c.runtimeSessionId,
    appSessionId: "s-1201",
    projectId: "p-recursive-core",
    cwd: c.cwd,
    snapshotDir: c.snapshotDir,
    options: { claudeBinary: MOCK_CLAUDE, maxTurns: 5 },
    messageKind: "execution" as const,
    message: "THE EXECUTION PROMPT",
    env: { MOCK_CLAUDE_LOG: c.log },
    ...extra
  };
}

async function collect(client: HostClient, runtimeSessionId: string, fromOffset: number, until: (events: Array<{ offset: number; event: ClaudeEvent }>) => boolean) {
  const events: Array<{ offset: number; event: ClaudeEvent }> = [];
  const states: HostSessionInfo[] = [];
  const subscription = client.subscribe(runtimeSessionId, fromOffset, { onEvent: (offset, _at, event) => events.push({ offset, event }), onState: (info) => states.push(info) });
  await subscription.ready;
  await waitUntil(() => until(events), 5000, "the expected events");
  subscription.close();
  return { events, states };
}

const logLines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const hasResult = (events: Array<{ event: ClaudeEvent }>, count = 1) => events.filter((entry) => entry.event.type === "result").length >= count;

describe("agent host: start, send, subscribe, replay", () => {
  it("starts a conversation as the project user in the worktree and reports it", async () => {
    const host = await startTestHost();
    const c = conversation();
    const info = await host.client.request<HostSessionInfo>(startRequest(c));
    expect(info).toMatchObject({ runtimeSessionId: c.runtimeSessionId, projectId: "p-recursive-core", cwd: c.cwd });
    expect(["starting", "running"]).toContain(info.state);
    await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    const started = logLines(c.log).find((entry) => entry.started);
    expect(started.cwd).toBe(c.cwd);
    expect(started.args).toEqual(expect.arrayContaining(["-p", "--output-format", "stream-json", "--max-turns", "5"]));
    const status = await host.client.status(c.runtimeSessionId);
    expect(status.sessions[0]).toMatchObject({ state: "idle", claudeSessionId: expect.stringMatching(/^mock-/), costUsd: 0.01 });
  });

  it("gives every event a monotonically increasing offset and replays the whole conversation from offset 0", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    await host.client.request({ op: "send", runtimeSessionId: c.runtimeSessionId, text: "second request" });
    const live = await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events, 2));
    const offsets = live.events.map((entry) => entry.offset);
    expect(offsets).toEqual(offsets.map((_, index) => index));
    const types = live.events.map((entry) => entry.event.type);
    expect(types.filter((type) => type === "result")).toHaveLength(2);
    expect(live.events.some((entry) => entry.event.type === "user_message" && entry.event.text === "second request")).toBe(true);
    // The execution prompt is logged as hidden, never its text.
    expect(JSON.stringify(live.events.filter((entry) => entry.event.type === "user_message"))).not.toContain("THE EXECUTION PROMPT");
    expect(live.events.find((entry) => entry.event.type === "user_message")?.event).toMatchObject({ hidden: true });
  });

  it("continues after a given offset: replay of the past, then the live tail, with no gap and no repeat", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    const first = await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    const next = first.events[first.events.length - 1]!.offset + 1;
    // Subscribe after the last known offset, then produce more output: only the new events arrive.
    const received: Array<{ offset: number; event: ClaudeEvent }> = [];
    const subscription = host.client.subscribe(c.runtimeSessionId, next, { onEvent: (offset, _at, event) => received.push({ offset, event }) });
    await subscription.ready;
    await host.client.request({ op: "send", runtimeSessionId: c.runtimeSessionId, text: "tail me" });
    await waitUntil(() => hasResult(received), 5000, "the live result");
    subscription.close();
    expect(received[0]!.offset).toBe(next);
    expect(received.map((entry) => entry.offset)).toEqual(received.map((_, index) => next + index));
  });

  it("replays a long conversation in pages, with live events arriving meanwhile, and recounts it after a restart", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    const ids = { sessionId: "s-1201", runtimeSessionId: c.runtimeSessionId };
    // Older history, written straight to the log: the restarted host counts it from there.
    for (let index = 0; index < 2300; index += 1) {
      appendRuntimeEvent(c.snapshotDir, { type: "assistant_text", text: `old-${index}` }, ids);
    }
    const restarted = await host.restart();
    const total = (await restarted.client.status(c.runtimeSessionId)).sessions[0]!.nextOffset;
    expect(total).toBeGreaterThan(2300);
    await restarted.client.request({ op: "resume", runtimeSessionId: c.runtimeSessionId, env: { MOCK_CLAUDE_LOG: c.log } });

    const received: Array<{ offset: number; event: ClaudeEvent }> = [];
    let sent: Promise<unknown> | undefined;
    const subscription = restarted.client.subscribe(c.runtimeSessionId, 0, {
      onEvent: (offset, _at, event) => {
        received.push({ offset, event });
        sent ??= restarted.client.request({ op: "send", runtimeSessionId: c.runtimeSessionId, text: "during replay" });
      }
    });
    await subscription.ready;
    const answered = () => {
      const at = received.findIndex((entry) => entry.event.type === "user_message" && entry.event.text === "during replay");
      return at >= 0 && hasResult(received.slice(at));
    };
    await waitUntil(answered, 5000, "the live result");
    subscription.close();
    expect(received.map((entry) => entry.offset)).toEqual(received.map((_, index) => index));
    expect(received.length).toBeGreaterThan(total);

    // The index is derived: without it the next host process builds it again and counts the same.
    const after = (await restarted.client.status(c.runtimeSessionId)).sessions[0]!.nextOffset;
    unlinkSync(join(c.snapshotDir, "events.idx"));
    const again = await restarted.restart();
    expect((await again.client.status(c.runtimeSessionId)).sessions[0]!.nextOffset).toBeGreaterThanOrEqual(after);
    const tail = await collect(again.client, c.runtimeSessionId, after - 3, (events) => events.length >= 3);
    expect(tail.events[0]!.offset).toBe(after - 3);
  });

  it("persists events and the raw stdin/stdout lines under the conversation's log folder", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    for (const file of ["events.ndjson", "stdout.ndjson", "stdin.ndjson"]) {
      expect(existsSync(join(c.snapshotDir, file))).toBe(true);
    }
    expect(readFileSync(join(c.snapshotDir, "stdout.ndjson"), "utf8")).toContain('"type\\":\\"result\\"');
  });

  it("reports the cost of the whole conversation and the Claude session id", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c, { env: { MOCK_CLAUDE_LOG: c.log, MOCK_CLAUDE_COST: "0.25" } }));
    await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    await host.client.request({ op: "send", runtimeSessionId: c.runtimeSessionId, text: "more" });
    const { events } = await collect(host.client, c.runtimeSessionId, 0, (list) => hasResult(list, 2));
    const results = events.filter((entry) => entry.event.type === "result").map((entry) => (entry.event as { totalCostUsd?: number }).totalCostUsd);
    expect(results).toEqual([0.25, 0.5]);
    expect((await host.client.status(c.runtimeSessionId)).sessions[0]!.costUsd).toBe(0.5);
  });

  it("refuses unknown conversations, a second process for the same conversation and a working directory outside the code folder", async () => {
    const host = await startTestHost({ allowedCwdRoots: [tmpdir()] });
    const c = conversation();
    await expect(host.client.request({ op: "send", runtimeSessionId: "nope", text: "x" })).rejects.toMatchObject({ hostCode: "not_found" });
    await host.client.request(startRequest(c));
    await expect(host.client.request(startRequest(c))).rejects.toMatchObject({ hostCode: "already_running" });
    const other = conversation();
    await expect(host.client.request(startRequest(other, { cwd: "/etc" }))).rejects.toMatchObject({ hostCode: "invalid_request" });
    await expect(host.client.request(startRequest(other, { snapshotDir: "/tmp/elsewhere/logs" }))).rejects.toMatchObject({ hostCode: "invalid_request" });
    await expect(host.client.request({ op: "send", runtimeSessionId: c.runtimeSessionId, text: "  " })).rejects.toBeInstanceOf(HostRequestError);
  });

  it("stops a conversation's process and marks it exited", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    await host.client.request({ op: "stop", runtimeSessionId: c.runtimeSessionId });
    expect((await host.client.status(c.runtimeSessionId)).sessions[0]).toMatchObject({ state: "exited", exitReason: "stopped" });
    await expect(host.client.request({ op: "send", runtimeSessionId: c.runtimeSessionId, text: "hello?" })).rejects.toMatchObject({ hostCode: "not_running" });
  });

  it("records a process that exits on its own", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c, { options: { claudeBinary: "/bin/false" } }));
    await waitUntil(async () => (await host.client.status(c.runtimeSessionId)).sessions[0]!.state === "exited", 5000, "the exit");
    const { events } = await collect(host.client, c.runtimeSessionId, 0, (list) => list.some((entry) => entry.event.type === "exit"));
    expect(events.some((entry) => entry.event.type === "exit")).toBe(true);
  });

  it("serves several subscribers of one conversation at once", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    const a = collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    const b = collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    const [first, second] = await Promise.all([a, b]);
    expect(first.events.map((entry) => entry.offset)).toEqual(second.events.map((entry) => entry.offset));
  });

  it("answers a permission response and an interrupt without breaking the conversation", async () => {
    const host = await startTestHost();
    const c = conversation();
    await host.client.request(startRequest(c));
    await collect(host.client, c.runtimeSessionId, 0, (events) => hasResult(events));
    await host.client.request({ op: "permission", runtimeSessionId: c.runtimeSessionId, toolUseId: "toolu_1", granted: true });
    await host.client.request({ op: "interrupt", runtimeSessionId: c.runtimeSessionId });
    await waitUntil(() => logLines(c.log).some((entry) => entry.other?.type === "permission_response") && logLines(c.log).some((entry) => entry.interrupt), 3000, "both messages at the process");
  });
});
