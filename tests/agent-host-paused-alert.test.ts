import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { HostClient } from "@/lib/agent-host/client";
import { PAUSED_ALERT_AFTER_MS, findStalePausedAlerts, listPausedConversations, markResuming, raisePausedAlerts } from "@/lib/agent-host/paused";
import type { HostView } from "@/lib/agent-host/paused";
import { reconcileHost } from "@/lib/agent-host/reconcile";
import { drainAgentHost } from "@/lib/agent-host/update";
import { noteAgentWorking } from "@/lib/autonomy/turns";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { getRuntimeSessionById, updateRuntimeSession, upsertRuntimeSessionByComposite } from "@/lib/claude/runtime-session-repo";
import {
  closeSystemAlert,
  countOpenAttentionForUser,
  createAttentionItem,
  createProject,
  getAttentionItem,
  getSessionById,
  listAttentionItems,
  listAttentionItemsForUser,
  resolveAttentionItem
} from "@/lib/mock-db";
import { PROJECT, clearBusyProject, executingSession } from "./autonomy-helpers";
import { MOCK_CLAUDE, closeTestHosts, startTestHost, waitUntil } from "./agent-host-harness";
import { makeTempDir } from "./temp";

afterAll(closeTestHosts);
beforeEach(() => {
  clearBusyProject();
});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
let sequence = 0;

/** A runtime session row the app believes is paused in the host. */
function pausedRow(options: { pausedMinutes?: number; projectId?: string } = {}) {
  const projectId = options.projectId ?? PROJECT;
  const session = executingSession({ idle: false, projectId });
  sequence += 1;
  const runtimeSessionId = `rt-paused-${sequence}`;
  upsertRuntimeSessionByComposite({ runtimeSessionId, userId: "u-admin", projectId, appSessionId: session.id, tabId: "t", cwd: "/tmp", snapshotDir: "/tmp", status: "active", started: true });
  updateRuntimeSession(runtimeSessionId, { hostOwned: true, hostState: "paused", pausedAt: minutesAgo(options.pausedMinutes ?? 10) });
  return { session, runtimeSessionId };
}

const alertsFor = (runtimeSessionId: string) => listAttentionItems().filter((item) => item.title.includes(`runtime ${runtimeSessionId}`));
const none = new Set<string>();

function view(overrides: { draining?: boolean; running?: number; manual?: string } = {}): HostView {
  return {
    host: { draining: overrides.draining ?? false, sessions: { starting: 0, running: overrides.running ?? 0, idle: 0, paused: 1, exited: 0 } } as HostView["host"],
    sessions: overrides.manual ? [{ runtimeSessionId: overrides.manual, pauseReason: "manual" } as HostView["sessions"][number]] : []
  };
}

const missingHost = () => new HostClient({ socketPath: join(makeTempDir("rf-gone-"), "none.sock"), connectTimeoutMs: 300 });

describe("the paused conversation alert", () => {
  it("waits for the threshold, then raises one warning linking to the session", () => {
    const young = pausedRow({ pausedMinutes: PAUSED_ALERT_AFTER_MS / 60_000 - 1 });
    const old = pausedRow();
    raisePausedAlerts(view(), none);
    raisePausedAlerts(view(), none);
    expect(alertsFor(young.runtimeSessionId)).toEqual([]);
    expect(alertsFor(old.runtimeSessionId)).toHaveLength(1);
    expect(alertsFor(old.runtimeSessionId)[0]).toMatchObject({
      severity: "warning",
      membersOnly: true,
      status: "open",
      projectId: PROJECT,
      link: `/projects/${PROJECT}/sessions/${old.session.id}`
    });
    expect(alertsFor(old.runtimeSessionId)[0]!.title).toContain(old.session.id);
  });

  it("holds while a drain still has turns running and skips manual pauses", () => {
    const row = pausedRow();
    raisePausedAlerts(view({ draining: true, running: 1 }), none);
    raisePausedAlerts(view({ manual: row.runtimeSessionId }), none);
    expect(alertsFor(row.runtimeSessionId)).toEqual([]);
    raisePausedAlerts(view({ draining: true }), none);
    expect(alertsFor(row.runtimeSessionId)).toHaveLength(1);
  });

  it("keeps separate items for two conversations and does not raise a dismissed one again, but does for a later pause", () => {
    const first = pausedRow();
    const second = pausedRow();
    raisePausedAlerts(undefined, none);
    const [a] = alertsFor(first.runtimeSessionId);
    const [b] = alertsFor(second.runtimeSessionId);
    expect(a!.id).not.toBe(b!.id);

    resolveAttentionItem(a!.id, "dismissed", "u-admin");
    raisePausedAlerts(undefined, none);
    expect(alertsFor(first.runtimeSessionId)).toHaveLength(1);

    // A new pause that began after the dismissed alert.
    updateRuntimeSession(first.runtimeSessionId, { pausedAt: new Date(Date.now() + 1000).toISOString() });
    raisePausedAlerts(undefined, none, new Date(Date.now() + PAUSED_ALERT_AFTER_MS + 60_000));
    expect(alertsFor(first.runtimeSessionId).map((item) => item.status).sort()).toEqual(["dismissed", "open"]);
  });

  it("finds the open alert stale once the conversation is resumed or exits", () => {
    const resumed = pausedRow();
    const exited = pausedRow();
    const still = pausedRow();
    raisePausedAlerts(undefined, none);
    updateRuntimeSession(exited.runtimeSessionId, { hostState: "exited", pausedAt: null });
    const stale = findStalePausedAlerts(new Set([resumed.runtimeSessionId]));
    expect(stale).toContain(alertsFor(resumed.runtimeSessionId)[0]!.id);
    expect(stale).toContain(alertsFor(exited.runtimeSessionId)[0]!.id);
    expect(stale).not.toContain(alertsFor(still.runtimeSessionId)[0]!.id);
  });

  it("is raised by reconcile while the host is unreachable, once, and closed when the host no longer has it", async () => {
    const row = pausedRow();
    const client = missingHost();
    await expect(reconcileHost({ client })).resolves.toMatchObject({ reachable: false });
    await reconcileHost({ client });
    expect(alertsFor(row.runtimeSessionId)).toHaveLength(1);

    const host = await startTestHost();
    // This host does not know the conversation: the first pass marks it exited and closes the alert.
    await reconcileHost({ client: host.client });
    const [item] = alertsFor(row.runtimeSessionId);
    expect(item).toMatchObject({ status: "acknowledged" });
    expect(item!.acknowledgedByUserId).toBeUndefined();
  });

  it("carries no conversation content or errors, and closes itself when the conversation resumes", async () => {
    const log = join(makeTempDir("rf-log-"), "claude.log");
    const env = { PATH: process.env.PATH, MOCK_CLAUDE_LOG: log };
    const host = await startTestHost({ buildEnv: () => ({ ...env }) as unknown as NodeJS.ProcessEnv });
    const session = executingSession({ idle: false, prompt: "DISTINCTIVE-PROMPT-TEXT" });
    const started = await startAgentInBackground(
      { sessionId: session.id },
      { client: host.client, claudeBinary: MOCK_CLAUDE, resolveAuth: async () => ({ mode: "api_key" as const, env: {} as NodeJS.ProcessEnv, info: { mode: "api_key" as const } }) }
    );
    const runtimeSessionId = started.ok ? started.runtimeSessionId : "";
    await waitUntil(() => getSessionById(session.id)?.agentTurn?.state === "idle", 5000, "the turn");
    await host.client.request({ op: "send", runtimeSessionId, text: "more SLOW:400" });
    await waitUntil(async () => (await host.client.status(runtimeSessionId)).sessions[0]!.state === "running", 5000, "the turn to run");
    await drainAgentHost({ client: host.client, timeoutMs: 3000 });
    await waitUntil(() => getRuntimeSessionById(runtimeSessionId)?.hostState === "paused" && getSessionById(session.id)?.agentTurn?.state === "idle", 5000, "the pause");
    // As when the process was stopped before its turn ended: there is something to resume.
    noteAgentWorking(session.id);
    const snapshot = getRuntimeSessionById(runtimeSessionId)!.snapshotDir;
    const conversation = readdirSync(snapshot).filter((name) => name.endsWith(".ndjson")).map((name) => readFileSync(join(snapshot, name), "utf8")).join("\n");
    expect(conversation).toContain("DISTINCTIVE-PROMPT-TEXT");

    const later = new Date(Date.now() + PAUSED_ALERT_AFTER_MS + 60_000);
    await host.client.request({ op: "undrain" });
    const failed = await reconcileHost({ client: host.client, now: later, resolveEnv: async () => Promise.reject(new Error("DISTINCTIVE-RESUME-ERROR")) });
    expect(failed.resumeFailed).toHaveLength(1);
    const [item] = alertsFor(runtimeSessionId);
    expect(item).toMatchObject({ status: "open" });
    expect(JSON.stringify(item)).not.toContain("DISTINCTIVE");

    const resumed = await reconcileHost({ client: host.client, now: later, resolveEnv: async () => ({}) });
    expect(resumed.resumed).toEqual([runtimeSessionId]);
    expect(getAttentionItem(item!.id)).toMatchObject({ status: "acknowledged" });
    expect(alertsFor(runtimeSessionId)).toHaveLength(1);
  });
});

describe("paused or resuming", () => {
  const client = (answer: HostView) => ({ request: vi.fn(async () => answer) }) as unknown as HostClient;

  it("says resuming only while the host is healthy and the pause is recent, or reconcile just resumed it", async () => {
    const recent = pausedRow({ pausedMinutes: 1 });
    const state = async (runtimeSessionId: string, options: { client: HostClient }) =>
      (await listPausedConversations(PROJECT, options)).find((entry) => entry.runtimeSessionId === runtimeSessionId)?.state;
    expect(await state(recent.runtimeSessionId, { client: client(view()) })).toBe("resuming");
    expect(await state(recent.runtimeSessionId, { client: client(view({ draining: true })) })).toBe("paused");
    expect(await state(recent.runtimeSessionId, { client: client(view({ manual: recent.runtimeSessionId })) })).toBe("paused");
    expect(await state(recent.runtimeSessionId, { client: missingHost() })).toBe("paused");

    const old = pausedRow();
    expect(await state(old.runtimeSessionId, { client: client(view()) })).toBe("paused");

    updateRuntimeSession(old.runtimeSessionId, { hostState: "starting", pausedAt: null });
    expect(await state(old.runtimeSessionId, { client: client(view()) })).toBeUndefined();
    markResuming(old.runtimeSessionId);
    expect(await state(old.runtimeSessionId, { client: client(view()) })).toBe("resuming");
  });

  it("does not ask the host when nothing is paused", async () => {
    const host = client(view());
    expect(await listPausedConversations("p-none", { client: host })).toEqual([]);
    expect(host.request).not.toHaveBeenCalled();
  });
});

describe("who sees the alert", () => {
  it("shows it to project members only, in the list and the count, administrators included", () => {
    const project = createProject({ name: "Paused Private", description: "x", githubOrg: "acme", createdByUserId: "u-power" });
    const counts = () => ["u-power", "u-admin", "u-standard"].map((userId) => countOpenAttentionForUser(userId));
    const before = counts();
    const row = pausedRow({ projectId: project.id });
    raisePausedAlerts(undefined, none);
    const [item] = alertsFor(row.runtimeSessionId);
    const sees = (userId: string) => listAttentionItemsForUser(userId, "open").some((entry) => entry.id === item!.id);
    expect([sees("u-power"), sees("u-admin"), sees("u-standard")]).toEqual([true, false, false]);
    // Other paused rows left by earlier tests may raise here too, but only in the shared project (power is its member).
    const after = counts();
    expect(after[0]! - before[0]!).toBeGreaterThanOrEqual(1);
    expect(listAttentionItemsForUser("u-admin").filter((entry) => entry.projectId === project.id)).toEqual([]);
    expect(listAttentionItemsForUser("u-standard").filter((entry) => entry.projectId === project.id)).toEqual([]);

    // Ordinary items are unchanged: administrators see every project's.
    const ordinary = createAttentionItem({ projectId: project.id, severity: "info", title: "Ordinary", detail: "d" }).item;
    expect(listAttentionItemsForUser("u-admin", "open").map((entry) => entry.id)).toContain(ordinary.id);
    expect(countOpenAttentionForUser("u-admin")).toBe(after[1]! + 1);
  });

  it("cannot be resolved without a user, and the system close only touches open members-only alerts", () => {
    const item = createAttentionItem({ projectId: PROJECT, severity: "warning", title: "Members item", detail: "d", membersOnly: true }).item;
    // @ts-expect-error a person's request always names the user
    expect(resolveAttentionItem(item.id, "acknowledged")).toBeUndefined();
    expect(resolveAttentionItem(item.id, "acknowledged", "")).toBeUndefined();
    expect(getAttentionItem(item.id)).toMatchObject({ status: "open" });

    const ordinary = createAttentionItem({ projectId: PROJECT, severity: "info", title: "Members item", detail: "d" }).item;
    expect(ordinary.id).not.toBe(item.id);
    closeSystemAlert(ordinary.id);
    expect(getAttentionItem(ordinary.id)).toMatchObject({ status: "open" });
  });

  it("only reconcile imports the system close", () => {
    const users: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
        } else if (/\.(ts|tsx|mjs)$/.test(entry.name) && readFileSync(path, "utf8").includes("closeSystemAlert")) {
          users.push(path);
        }
      }
    };
    ["app", "components", "lib", "scripts"].forEach(walk);
    expect(users.sort()).toEqual([join("lib", "agent-host", "reconcile.ts"), join("lib", "mock-db.ts")]);
  });
});
