import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/auth", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/lib/claude/auth-resolver", () => ({
  resolveClaudeRuntimeAuth: vi.fn(async () => ({ mode: "api_key", env: { ANTHROPIC_API_KEY: "sk-test" }, info: { mode: "api_key" } }))
}));
vi.mock("@/lib/session-workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/session-workspace")>()),
  prepareSessionWorkspace: vi.fn(async () => ({ ok: true, cwd: (await import("./temp")).makeTempDir("rf-stream-") }))
}));

vi.mock("@/lib/mock-db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mock-db")>();
  return { ...actual, createDocumentationTask: vi.fn(actual.createDocumentationTask) };
});
vi.mock("@/lib/playbooks/owner-guidance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/playbooks/owner-guidance")>();
  return { ...actual, queueOwnerBootstrapTasks: vi.fn(actual.queueOwnerBootstrapTasks) };
});

import { GET } from "@/app/api/claude/stream/route";
import { HostClient, HostUnreachable, setHostClientForTests } from "@/lib/agent-host/client";
import { resolveStartOffset, resolveTail } from "@/lib/agent-host/stream-offset";
import { getSessionUser } from "@/lib/auth";
import { resolveClaudeRuntimeAuth } from "@/lib/claude/auth-resolver";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { resetClaudeSessionStoreForTests } from "@/lib/claude/session-store";
import { permissionState } from "@/lib/claude/permission-state";
import { armPermissionRequest, permissionDecisionKey, setPermissionGraceForTests } from "@/lib/claude/permission-requests";
import { upsertPermissionRequest } from "@/lib/claude/runtime-session-repo";
import type { ClaudeSseFrame } from "@/lib/claude/types";
import { createDocumentationTask, findDecisionByKey, hasProjectAccess, installOwnerTemplatesForProject, listUsers, patchSession, setRoleModel } from "@/lib/mock-db";
import { hostBackoffSnapshot, resetHostBackoffForTests } from "@/lib/agent-host/backoff";
import { queueOwnerBootstrapTasks } from "@/lib/playbooks/owner-guidance";
import { clearBusyProject, executingSession } from "./autonomy-helpers";
import { MOCK_CLAUDE, startTestHost, waitUntil } from "./agent-host-harness";
import { makeTempDir } from "./temp";

const admin = { id: "u-admin", username: "admin", email: "admin@recursive.factory", passwordHash: "", role: "admin", active: true, createdAt: "", updatedAt: "" } as never;

interface Parsed {
  id?: number;
  frame: ClaudeSseFrame;
  retry?: number;
}

function parseSse(text: string): Parsed[] {
  return text
    .split("\n\n")
    .filter((block) => block.includes("data: "))
    .map((block) => {
      const id = block.match(/^id: (\d+)$/m)?.[1];
      const retry = block.match(/^retry: (\d+)$/m)?.[1];
      return { id: id === undefined ? undefined : Number(id), retry: retry === undefined ? undefined : Number(retry), frame: JSON.parse(block.match(/^data: (.*)$/m)![1]!) as ClaudeSseFrame };
    });
}

/** Reads the stream until `done` is satisfied by the frames so far, then cancels it (like a browser closing the page). */
async function readStream(response: Response, done: (frames: Parsed[]) => boolean, timeoutMs = 5000): Promise<Parsed[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 200))]);
    if (chunk.value) {
      text += decoder.decode(chunk.value, { stream: true });
    }
    if (done(parseSse(text))) {
      break;
    }
    if (chunk.done && !chunk.value && done(parseSse(text))) {
      break;
    }
  }
  await reader.cancel();
  return parseSse(text);
}

function get(sessionId: string, headers: Record<string, string> = {}, query = "") {
  const url = `http://localhost/api/claude/stream?projectId=p-recursive-core&sessionId=${sessionId}&tabId=tab-1${query}`;
  return GET(new Request(url, { headers }));
}

const hasResult = (frames: Parsed[]) => frames.some((entry) => entry.frame.event.type === "result");

describe("GET /api/claude/stream (host-backed)", () => {
  it("does not count a browser that was gone before the stream was built", async () => {
    clearBusyProject();
    await startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), ...(env ?? {}) }) as NodeJS.ProcessEnv });
    const session = executingSession({ idle: false });
    vi.mocked(getSessionUser).mockResolvedValue(admin);
    process.env.PATH = `${join(__dirname, "fixtures", "bin")}:${process.env.PATH}`;
    const abort = new AbortController();
    abort.abort();
    await GET(new Request(`http://localhost/api/claude/stream?projectId=p-recursive-core&sessionId=${session.id}&tabId=tab-1`, { signal: abort.signal }));
    expect([...permissionState().browsers]).toEqual([]);
  });

  for (const leave of ["cancel", "abort"] as const) {
    it(`counts as an attached browser until ${leave}, then asks about a pending permission`, async () => {
      clearBusyProject();
      await startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), ...(env ?? {}) }) as NodeJS.ProcessEnv });
      const session = executingSession({ idle: false });
      vi.mocked(getSessionUser).mockResolvedValue(admin);
      process.env.PATH = `${join(__dirname, "fixtures", "bin")}:${process.env.PATH}`;
      setPermissionGraceForTests(20);

      const abort = new AbortController();
      const response = await GET(new Request(`http://localhost/api/claude/stream?projectId=p-recursive-core&sessionId=${session.id}&tabId=tab-1`, { signal: abort.signal }));
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      // The turn's result clears stored requests, so the request is added after it.
      await waitUntil(async () => {
        const chunk = await reader.read();
        text += decoder.decode(chunk.value, { stream: true });
        return hasResult(parseSse(text));
      }, 5000, "the first turn");
      const runtimeSessionId = parseSse(text)[0]!.frame.runtimeSessionId;
      upsertPermissionRequest({ runtimeSessionId, toolUseId: "tool-1", toolName: "Bash", input: {} });
      armPermissionRequest(runtimeSessionId, "tool-1");
      const key = permissionDecisionKey(runtimeSessionId, "tool-1");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(findDecisionByKey("p-recursive-core", key)).toBeUndefined();

      if (leave === "abort") abort.abort();
      else await reader.cancel();
      await waitUntil(() => findDecisionByKey("p-recursive-core", key)?.status === "open", 5000, "the question");
    });
  }

  it("starts the conversation in the host, replays it from offset 0 on reconnect and continues after Last-Event-ID", async () => {
    clearBusyProject();
    const host = await startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), ...(env ?? {}) }) as NodeJS.ProcessEnv });
    const session = executingSession({ idle: false });
    vi.mocked(getSessionUser).mockResolvedValue(admin);
    // The conversation's process is the mock (the route starts it with the default binary: point the host at the mock).
    process.env.PATH = `${join(__dirname, "fixtures", "bin")}:${process.env.PATH}`;

    const first = await readStream(await get(session.id), hasResult);
    expect(first.some((entry) => entry.frame.event.type === "init")).toBe(true);
    expect(hasResult(first)).toBe(true);
    const ids = first.filter((entry) => entry.id !== undefined).map((entry) => entry.id!);
    expect(ids).toEqual(ids.map((_, index) => index));
    expect(first[0]!.frame.runtimeSessionId).toBeTruthy();

    // A reload (no Last-Event-ID) replays everything, in order, with the same offsets.
    const replay = await readStream(await get(session.id), (frames) => frames.filter((entry) => entry.id !== undefined).length >= ids.length);
    expect(replay.filter((entry) => entry.id !== undefined).map((entry) => entry.id)).toEqual(ids);

    // Web restart: the in-memory links are gone; the browser reconnects with Last-Event-ID and gets only what is new.
    resetClaudeSessionStoreForTests();
    const lastSeen = ids[ids.length - 1]!;
    const runtimeSessionId = first[0]!.frame.runtimeSessionId;
    await host.client.request({ op: "send", runtimeSessionId, text: "more work" });
    const resumed = await readStream(await get(session.id, { "Last-Event-ID": String(lastSeen) }), (frames) => hasResult(frames));
    const resumedIds = resumed.filter((entry) => entry.id !== undefined).map((entry) => entry.id!);
    expect(resumedIds[0]).toBe(lastSeen + 1);
    expect(resumed.some((entry) => entry.frame.event.type === "user_message" && entry.frame.event.text === "more work")).toBe(true);
    await waitUntil(async () => (await host.client.status(runtimeSessionId)).sessions[0]!.state === "idle", 3000, "idle");
  });

  it("starts the conversation with the deny list its execution prompt names", async () => {
    clearBusyProject();
    const log = join(makeTempDir("rf-stream-log-"), "claude.log");
    await startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), MOCK_CLAUDE_LOG: log, ...(env ?? {}) }) as NodeJS.ProcessEnv });
    const session = executingSession({ idle: false });
    vi.mocked(getSessionUser).mockResolvedValue(admin);
    process.env.PATH = `${join(__dirname, "fixtures", "bin")}:${process.env.PATH}`;

    await readStream(await get(session.id), hasResult);

    const lines = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const args: string[] = lines.find((entry) => entry.started).args;
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe("Bash(rm *),Bash(sudo *),Bash(npm run smoke:reviewer-schemas *),Bash(node *smoke-reviewer-schemas.mjs*),Bash(node *isolation-smoke.js*),Bash(bash *smoke-in-container.sh*)");
    expect(lines.find((entry) => entry.stdin).stdin).toContain("These are denied in this session: `rm`, `sudo`, `Bash(npm run smoke:reviewer-schemas *)`, `Bash(node *smoke-reviewer-schemas.mjs*)`, `Bash(node *isolation-smoke.js*)`, `Bash(bash *smoke-in-container.sh*)`.");
  });

  /** A conversation started by its owner through the route, idle again, with `total` logged events. */
  async function idleConversation() {
    clearBusyProject();
    const host = await startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), ...(env ?? {}) }) as NodeJS.ProcessEnv });
    const session = executingSession({ idle: false });
    vi.mocked(getSessionUser).mockResolvedValue(admin);
    process.env.PATH = `${join(__dirname, "fixtures", "bin")}:${process.env.PATH}`;
    const first = await readStream(await get(session.id), hasResult);
    const runtimeSessionId = first[0]!.frame.runtimeSessionId;
    await waitUntil(async () => (await host.client.status(runtimeSessionId)).sessions[0]!.state === "idle", 3000, "idle");
    const total = first.filter((entry) => entry.id !== undefined).length;
    return { host, session, first, total };
  }

  const eventIds = (frames: Parsed[]) => frames.filter((entry) => entry.id !== undefined).map((entry) => entry.id!);
  const atLeast = (count: number) => (frames: Parsed[]) => eventIds(frames).length >= count;

  it("refuses ?tail= from a signed-in user who does not own the session: 403, no events, no history", async () => {
    const { host, session, first } = await idleConversation();
    expect(first.some((entry) => entry.frame.history)).toBe(false);
    const status = vi.spyOn(host.client, "status");
    const subscribe = vi.spyOn(host.client, "subscribe");
    // A standard user with access to the project.
    const member = listUsers().find((user) => user.id !== session.userId && hasProjectAccess(user.id, "p-recursive-core"));
    expect(member).toBeDefined();
    vi.mocked(getSessionUser).mockResolvedValue(member!);

    const refused = await get(session.id, {}, "&tail=2");
    expect(refused.status).toBe(403);
    expect(refused.headers.get("content-type")).toBe("application/json");
    // The whole body: nothing of the conversation is in it.
    expect(await refused.json()).toEqual({ error: "forbidden", error_description: "Session ownership mismatch." });
    expect(status).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("serves the latest events on ?tail= after a history frame with four fields", async () => {
    const { session, total } = await idleConversation();
    const tail = await readStream(await get(session.id, {}, "&tail=2"), atLeast(2));
    expect(tail[0]!.id).toBeUndefined();
    expect(Object.keys(tail[0]!.frame).sort()).toEqual(["appSessionId", "event", "history", "projectId", "runtimeSessionId"]);
    expect(tail[0]!.frame.event.type).toBe("heartbeat");
    expect(Object.keys(tail[0]!.frame.history!).sort()).toEqual(["authMode", "claudeSessionId", "startOffset", "totalCostUsd"]);
    expect(tail[0]!.frame.history).toMatchObject({ startOffset: total - 2, claudeSessionId: expect.stringMatching(/^mock-/), totalCostUsd: expect.any(Number) });
    expect(tail[0]!.frame.history!.authMode).toBe("api key");
    expect(eventIds(tail)).toEqual([total - 2, total - 1]);
  });

  it("names the auth mode only as a label, with no token, environment value or home path in the history frame", async () => {
    const logins = [
      { mode: "cli_login", variable: "CLAUDE_CODE_OAUTH_TOKEN", value: "oauth-test-value", label: "subscription" },
      { mode: "api_key", variable: "ANTHROPIC_API_KEY", value: "sk-test-value", label: "api key" }
    ] as const;
    for (const login of logins) {
      vi.mocked(resolveClaudeRuntimeAuth).mockResolvedValue({ mode: login.mode, env: { [login.variable]: login.value } as unknown as NodeJS.ProcessEnv, info: { mode: login.mode } });
      resetClaudeSessionStoreForTests();
      const { session } = await idleConversation();
      const [frame] = await readStream(await get(session.id, {}, "&tail=2"), (frames) => frames.length > 0);
      expect(frame!.frame.history!.authMode).toBe(login.label);
      const text = JSON.stringify(frame);
      for (const hidden of [login.value, login.variable, process.env.HOME!, tmpdir()]) {
        expect(text).not.toContain(hidden);
      }
    }
    vi.mocked(resolveClaudeRuntimeAuth).mockResolvedValue({ mode: "api_key", env: { ANTHROPIC_API_KEY: "sk-test" } as unknown as NodeJS.ProcessEnv, info: { mode: "api_key" } });
  });

  it("replays from 0 for a tail that is not a positive whole number, and lets Last-Event-ID and ?from= win over it", async () => {
    const { session, total } = await idleConversation();
    for (const bad of ["0", "-1", "abc", "1e9", "1.5"]) {
      const frames = await readStream(await get(session.id, {}, `&tail=${bad}`), atLeast(total));
      expect(frames.some((entry) => entry.frame.history), bad).toBe(false);
      expect(eventIds(frames)[0], bad).toBe(0);
    }
    const from = await readStream(await get(session.id, {}, "&tail=2&from=1"), atLeast(total - 1));
    expect(from.some((entry) => entry.frame.history)).toBe(false);
    expect(eventIds(from)[0]).toBe(1);
    const resumed = await readStream(await get(session.id, { "Last-Event-ID": "0" }, "&tail=2"), atLeast(total - 1));
    expect(resumed.some((entry) => entry.frame.history)).toBe(false);
    expect(eventIds(resumed)[0]).toBe(1);
  });

  it("asks the browser to retry when the host cannot say how long the conversation is", async () => {
    clearBusyProject();
    const host = await startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), ...(env ?? {}) }) as NodeJS.ProcessEnv });
    const session = executingSession({ idle: false });
    vi.mocked(getSessionUser).mockResolvedValue(admin);
    const status = vi.spyOn(host.client, "status").mockRejectedValue(new HostUnreachable("The agent host went away."));
    const frames = await readStream(await get(session.id, {}, "&tail=10"), (list) => list.length > 0);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.retry).toBe(5000);
    expect(frames[0]!.frame.event).toMatchObject({ type: "error", code: "agent_host_unreachable", fatal: false });
    status.mockRestore();
  });

  it("asks the browser to retry on a host that is too old, without the backoff for one that is away", async () => {
    clearBusyProject();
    resetHostBackoffForTests();
    const host = await startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), ...(env ?? {}) }) as NodeJS.ProcessEnv });
    expect(setRoleModel("p-recursive-core", "builder", { model: "opus" }, "u-admin").ok).toBe(true);
    const hello = vi.spyOn(host.client, "hello").mockResolvedValue({ ...host.host.info(), features: undefined });
    const session = executingSession({ idle: false });
    vi.mocked(getSessionUser).mockResolvedValue(admin);
    const frames = await readStream(await get(session.id), (list) => list.length > 0);
    expect(frames[0]!.retry).toBe(5000);
    expect(frames[0]!.frame.event).toMatchObject({ type: "error", fatal: false, message: expect.stringContaining("too old") });
    expect(hostBackoffSnapshot().failures).toBe(0);
    hello.mockRestore();
  });

  it("tells the browser the agent host is unreachable, asks it to retry, and is not fatal", async () => {
    clearBusyProject();
    setHostClientForTests(new HostClient({ socketPath: join(makeTempDir("rf-nohost-"), "none.sock"), connectTimeoutMs: 300 }));
    const session = executingSession({ idle: false });
    vi.mocked(getSessionUser).mockResolvedValue(admin);
    const response = await get(session.id);
    const frames = await readStream(response, (list) => list.length > 0);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.retry).toBe(5000);
    expect(frames[0]!.frame.event).toMatchObject({ type: "error", code: "agent_host_unreachable", message: expect.stringContaining("agent host") });
    expect(frames[0]!.frame.event).not.toMatchObject({ fatal: true });
    expect(frames[0]!.frame.final).toBeFalsy();
  });
});

describe("owner bootstrap tasks at session start", () => {
  const resolveAuth = async () => ({ mode: "api_key" as const, env: { ANTHROPIC_API_KEY: "sk-test" } as unknown as NodeJS.ProcessEnv, info: { mode: "api_key" as const } });

  async function host() {
    clearBusyProject();
    vi.mocked(queueOwnerBootstrapTasks).mockClear();
    vi.mocked(getSessionUser).mockResolvedValue(admin);
    process.env.PATH = `${join(__dirname, "fixtures", "bin")}:${process.env.PATH}`;
    return startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), ...(env ?? {}) }) as NodeJS.ProcessEnv });
  }

  const fresh = () => {
    const session = executingSession({ idle: false });
    patchSession(session.id, { worktreePath: makeTempDir("rf-start-") });
    return session;
  };

  it("do not block either start path when queueing fails", async () => {
    const { client } = await host();
    installOwnerTemplatesForProject("p-recursive-core", { enableSchedules: false });
    const failure = () => {
      throw new Error("database is full");
    };
    vi.mocked(createDocumentationTask).mockClear().mockImplementationOnce(failure).mockImplementationOnce(failure);
    const frames = await readStream(await get(fresh().id), hasResult);
    expect(hasResult(frames)).toBe(true);
    expect(await startAgentInBackground({ sessionId: fresh().id }, { resolveAuth, client, claudeBinary: MOCK_CLAUDE })).toMatchObject({ ok: true });
    expect(createDocumentationTask).toHaveBeenCalledTimes(2);
  });

  it("are queued when the stream route starts a new conversation, and not when it reconnects", async () => {
    await host();
    const session = fresh();
    await readStream(await get(session.id), hasResult);
    expect(queueOwnerBootstrapTasks).toHaveBeenCalledTimes(1);
    resetClaudeSessionStoreForTests();
    await readStream(await get(session.id), hasResult);
    expect(queueOwnerBootstrapTasks).toHaveBeenCalledTimes(1);
  });

  it("are queued when a background start begins a new conversation", async () => {
    const { client } = await host();
    const session = fresh();
    expect(await startAgentInBackground({ sessionId: session.id }, { resolveAuth, client, claudeBinary: MOCK_CLAUDE })).toMatchObject({ ok: true });
    expect(queueOwnerBootstrapTasks).toHaveBeenCalledTimes(1);
    expect(await startAgentInBackground({ sessionId: session.id, message: "more" }, { resolveAuth, client, claudeBinary: MOCK_CLAUDE })).toMatchObject({ ok: true });
    expect(queueOwnerBootstrapTasks).toHaveBeenCalledTimes(1);
  });
});

describe("resolveStartOffset", () => {
  const request = (headers: Record<string, string> = {}, query = "") => new Request(`http://localhost/x${query}`, { headers });

  it("starts at 0 without a hint, after Last-Event-ID with one, at ?from= when given", () => {
    expect(resolveStartOffset(request())).toBe(0);
    expect(resolveStartOffset(request({ "last-event-id": "41" }))).toBe(42);
    expect(resolveStartOffset(request({}, "?from=7"))).toBe(7);
    expect(resolveStartOffset(request({ "last-event-id": "nonsense" }))).toBe(0);
    expect(resolveStartOffset(request({ "last-event-id": "-3" }))).toBe(0);
  });

  it("starts at the latest ?tail= events unless the browser says where to continue", () => {
    expect(resolveStartOffset(request({}, "?tail=10"), 25)).toBe(15);
    expect(resolveStartOffset(request({}, "?tail=100"), 25)).toBe(0);
    expect(resolveStartOffset(request({}, "?tail=10&from=3"), 25)).toBe(3);
    expect(resolveStartOffset(request({ "last-event-id": "4" }, "?tail=10&from=3"), 25)).toBe(5);
    for (const bad of ["0", "-1", "1.5", "abc", "", "1e3", "1e9"]) {
      expect(resolveTail(request({}, `?tail=${bad}`))).toBeUndefined();
      expect(resolveStartOffset(request({}, `?tail=${bad}`), 25)).toBe(0);
    }
  });
});
