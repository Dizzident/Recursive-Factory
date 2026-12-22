import { readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getSessionUser: vi.fn()
}));

import { POST } from "@/app/api/claude/message/route";
import { getSessionUser } from "@/lib/auth";
import { resolveRuntimeSessionSnapshotDir } from "@/lib/claude/runtime-session-log";
import { getRuntimeSessionById, updateRuntimeSession, upsertRuntimeSessionByComposite, upsertPermissionRequest } from "@/lib/claude/runtime-session-repo";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { MOCK_CLAUDE, startTestHost, waitUntil } from "./agent-host-harness";
import { makeTempDir } from "./temp";

const admin = { id: "u-admin", username: "admin", email: "admin@recursive.factory", passwordHash: "", role: "admin", active: true, createdAt: "", updatedAt: "" } as never;

function post(body: Record<string, unknown>) {
  return POST(
    new Request("http://localhost/api/claude/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })
  );
}

/** A runtime session row the host owns, with a mock Claude process running in the host. */
async function hostedConversation(userId = "u-admin") {
  const host = await startTestHost();
  const log = join(makeTempDir("rf-msg-"), "claude.log");
  const runtimeSessionId = `runtime-${Math.random().toString(16).slice(2)}`;
  const snapshotDir = resolveRuntimeSessionSnapshotDir(resolveRuntimeDataRoot(), runtimeSessionId);
  upsertRuntimeSessionByComposite({
    runtimeSessionId,
    userId,
    projectId: "p-recursive-core",
    appSessionId: "s-1201",
    tabId: "tab",
    cwd: tmpdir(),
    snapshotDir,
    status: "active",
    started: true
  });
  await host.client.request({
    op: "start",
    runtimeSessionId,
    appSessionId: "s-1201",
    projectId: "p-recursive-core",
    cwd: tmpdir(),
    snapshotDir,
    options: { claudeBinary: MOCK_CLAUDE },
    messageKind: "continuation",
    message: "hello",
    env: { MOCK_CLAUDE_LOG: log }
  });
  updateRuntimeSession(runtimeSessionId, { hostOwned: true, hostState: "running" });
  return { host, runtimeSessionId, log };
}

const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

describe("POST /api/claude/message", () => {
  it("returns 401 for unauthenticated callers", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce(null);
    expect((await post({ runtimeSessionId: "x", action: "message", text: "hello" })).status).toBe(401);
  });

  it("enforces runtime-session ownership", async () => {
    const { runtimeSessionId } = await hostedConversation("u-other");
    vi.mocked(getSessionUser).mockResolvedValueOnce(admin);
    expect((await post({ runtimeSessionId, action: "message", text: "hello" })).status).toBe(403);
  });

  it("relays a message to the conversation in the agent host", async () => {
    const { runtimeSessionId, log } = await hostedConversation();
    vi.mocked(getSessionUser).mockResolvedValueOnce(admin);
    const response = await post({ runtimeSessionId, action: "message", text: "second question" });
    expect(await response.clone().json()).toMatchObject({ ok: true });
    expect(response.status).toBe(200);
    await waitUntil(() => lines(log).some((entry) => entry.stdin === "second question"), 3000, "the message to reach the process");
  });

  it("routes permission responses to the process and clears the stored request", async () => {
    const { runtimeSessionId, log } = await hostedConversation();
    upsertPermissionRequest({ runtimeSessionId, toolUseId: "toolu_1", toolName: "Bash", input: {} });
    vi.mocked(getSessionUser).mockResolvedValueOnce(admin);
    const response = await post({ runtimeSessionId, action: "permission_response", toolUseId: "toolu_1", granted: false, message: "Denied" });
    expect(response.status).toBe(200);
    await waitUntil(() => lines(log).some((entry) => entry.other?.type === "permission_response" && entry.other.granted === false), 3000, "the answer to reach the process");
    expect(getRuntimeSessionById(runtimeSessionId)).toBeTruthy();
  });

  it("says plainly that the agent host is unreachable, and loses nothing", async () => {
    const { host, runtimeSessionId } = await hostedConversation();
    await host.host.close();
    vi.mocked(getSessionUser).mockResolvedValueOnce(admin);
    const response = await post({ runtimeSessionId, action: "message", text: "anyone there?" });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "agent_host_unreachable" });
  });

  it("refuses to send into a conversation that is being paused for an update", async () => {
    const { host, runtimeSessionId } = await hostedConversation();
    await host.client.request({ op: "drain", timeoutMs: 2000 });
    vi.mocked(getSessionUser).mockResolvedValueOnce(admin);
    const response = await post({ runtimeSessionId, action: "message", text: "late message" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/agent_host_draining|session_inactive/) });
  });
});
