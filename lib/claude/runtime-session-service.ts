import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";

import { dropPermissionRequests } from "@/lib/claude/permission-requests";
import {
  attachRuntimeManager,
  destroyRuntimeManager,
  getRuntimeManager,
  isRuntimeManagerLive,
  markRuntimeManagerStarted
} from "@/lib/claude/session-store";
import {
  ensureRuntimeSnapshotDir,
  resolveRuntimeSessionSnapshotDir,
  writeRuntimeSnapshotMeta
} from "@/lib/claude/runtime-session-log";
import { isLiveState } from "@/lib/agent-host/protocol";
import { getHostClient } from "@/lib/agent-host/client";
import {
  deleteRuntimeSession,
  getRuntimeSessionByComposite,
  getRuntimeSessionById,
  listRuntimeSessionsByStatuses,
  listRuntimeSessionsForAppSession,
  touchRuntimeSession,
  updateRuntimeSession,
  upsertPermissionRequest,
  upsertRuntimeSessionByComposite
} from "@/lib/claude/runtime-session-repo";
import { noteAgentWorking } from "@/lib/autonomy/turns";
import { createAttentionItem, getProjectById, getSessionById, listClaudeUsage, listSessionsForProject, patchSession, recordClaudeUsage } from "@/lib/mock-db";
import type { ClaudeRuntimeSessionRow, ClaudeRuntimeSessionStatus } from "@/lib/claude/runtime-session-repo";
import type { RuntimeManager } from "@/lib/claude/session-store";
import type { ClaudeEvent, ClaudePermissionRequest, ClaudeRuntimeAuthInfo } from "@/lib/claude/types";

export const SESSION_TTL_MS = 30 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

let cleanupTimerStarted = false;

function runtimeStatusForDetached(status: ClaudeRuntimeSessionStatus): ClaudeRuntimeSessionStatus {
  return status === "active" ? "detached" : status;
}

function toMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function nowIso(): string {
  return new Date().toISOString();
}

function writeMeta(input: {
  snapshotDir: string;
  runtimeSessionId: string;
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
  cwd: string;
  authMode?: "cli_login" | "api_key" | "unavailable";
  status: ClaudeRuntimeSessionStatus;
  createdAt: string;
  updatedAt: string;
}): void {
  writeRuntimeSnapshotMeta(input.snapshotDir, {
    runtimeSessionId: input.runtimeSessionId,
    userId: input.userId,
    projectId: input.projectId,
    appSessionId: input.appSessionId,
    tabId: input.tabId,
    cwd: input.cwd,
    authMode: input.authMode,
    status: input.status,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt
  });
}

export function runMaintenance(): void {
  const now = Date.now();
  const activeOrDetached = listRuntimeSessionsByStatuses(["active", "detached"]);
  for (const session of activeOrDetached) {
    // A conversation paused for a host update is waiting, not idle: it is resumed, never expired.
    if (session.hostState === "paused" || now - toMs(session.lastActivityAt) <= SESSION_TTL_MS) {
      continue;
    }

    updateRuntimeSession(session.runtimeSessionId, {
      status: "expired",
      lastActivityAt: nowIso()
    });
    destroyRuntimeManager(session.runtimeSessionId);
    // Now, not on the exit event: the host may be unreachable and the question must not outlive the conversation.
    dropPermissionRequests(session.runtimeSessionId);
    if (session.hostOwned) {
      // The idle process is the host's: ask it to stop (best effort; an unreachable host keeps it until the next pass).
      void getHostClient().request({ op: "stop", runtimeSessionId: session.runtimeSessionId }).catch(() => undefined);
    }
  }

  const expirable = listRuntimeSessionsByStatuses(["expired", "ended"]);
  for (const session of expirable) {
    if (now - toMs(session.updatedAt) <= RETENTION_MS) {
      continue;
    }

    if (existsSync(session.snapshotDir)) {
      rmSync(session.snapshotDir, { recursive: true, force: true });
    }
    destroyRuntimeManager(session.runtimeSessionId);
    deleteRuntimeSession(session.runtimeSessionId);
  }
}

/** True when the row's conversation has a running process (the host's last reported state, or a live link in this server). */
function isRowLive(row: ClaudeRuntimeSessionRow): boolean {
  return (row.hostOwned && isLiveState(row.hostState)) || isRuntimeManagerLive(row.runtimeSessionId);
}

/** True when a Claude process is currently running for the app session (any tab, any user). */
export function hasLiveRuntimeForAppSession(appSessionId: string): boolean {
  return listRuntimeSessionsForAppSession(appSessionId).some(isRowLive);
}

/**
 * True when the agent host owns the app session's conversation, running or paused for a host update. Interrupted-session
 * recovery leaves such sessions alone: the host (and the update orchestrator) continues them.
 */
export function hasHostOwnedRuntimeForAppSession(appSessionId: string): boolean {
  return listRuntimeSessionsForAppSession(appSessionId).some((row) => row.hostOwned && (isLiveState(row.hostState) || row.hostState === "paused"));
}

/**
 * Tab of the live Claude process of an app session, if any. A browser that opens the session attaches to that process
 * (for example one the autopilot started in the background) instead of starting a second one in the same checkout.
 */
export function findLiveRuntimeTabForAppSession(appSessionId: string, userId: string): string | undefined {
  return listRuntimeSessionsForAppSession(appSessionId).find((row) => row.userId === userId && (isRowLive(row) || (row.hostOwned && row.hostState === "paused")))?.tabId;
}

/**
 * True while an executing session of the project has a live Claude process working in its checkout.
 * Completed/failed sessions are ignored: opening one resumes an idle process that does nothing until a
 * follow-up message, and sending one moves the session back to executing.
 */
export function hasLiveRuntimeForProject(projectId: string): boolean {
  return listSessionsForProject(projectId).some((session) => session.status === "executing" && hasLiveRuntimeForAppSession(session.id));
}

export function ensureRuntimeSessionMaintenance(): void {
  if (cleanupTimerStarted) {
    return;
  }
  cleanupTimerStarted = true;
  const timer = setInterval(runMaintenance, CLEANUP_INTERVAL_MS);
  timer.unref();
}

export interface RuntimeSessionHydrated {
  runtimeSessionId: string;
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
  status: ClaudeRuntimeSessionStatus;
  started: boolean;
  claudeSessionId?: string;
  auth: ClaudeRuntimeAuthInfo;
  cwd: string;
  snapshotDir: string;
  manager: RuntimeManager;
  recovered: boolean;
}

export function getRuntimeSessionForMessage(runtimeSessionId: string): RuntimeSessionHydrated | undefined {
  const row = getRuntimeSessionById(runtimeSessionId);
  if (!row) {
    return undefined;
  }
  const managerRecord = getRuntimeManager(runtimeSessionId);
  if (!managerRecord) {
    return undefined;
  }

  return {
    runtimeSessionId: row.runtimeSessionId,
    userId: row.userId,
    projectId: row.projectId,
    appSessionId: row.appSessionId,
    tabId: row.tabId,
    status: row.status,
    started: managerRecord.started,
    claudeSessionId: row.claudeSessionId,
    auth: { mode: row.authMode || "unavailable" },
    cwd: row.cwd,
    snapshotDir: row.snapshotDir,
    manager: managerRecord.manager,
    recovered: false
  };
}

export function ensureRuntimeSession(input: {
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
  storagePath: string;
  cwd: string;
  auth: ClaudeRuntimeAuthInfo;
  createManager: (options: { resumeSessionId?: string; snapshotDir: string; runtimeSessionId: string }) => RuntimeManager;
}): RuntimeSessionHydrated {
  ensureRuntimeSessionMaintenance();
  // Callers await between loading the project and this call: it may have been deleted since.
  if (!getProjectById(input.projectId)) {
    throw new Error("This project was deleted.");
  }

  const runtimeCandidate = randomUUID();
  const snapshotDir = resolveRuntimeSessionSnapshotDir(input.storagePath, runtimeCandidate);
  ensureRuntimeSnapshotDir(snapshotDir);
  const existing = getRuntimeSessionByComposite({
    userId: input.userId,
    projectId: input.projectId,
    appSessionId: input.appSessionId,
    tabId: input.tabId
  });

  let row = upsertRuntimeSessionByComposite({
    runtimeSessionId: runtimeCandidate,
    userId: input.userId,
    projectId: input.projectId,
    appSessionId: input.appSessionId,
    tabId: input.tabId,
    cwd: input.cwd,
    snapshotDir,
    authMode: input.auth.mode,
    status: existing?.status || "detached",
    started: existing?.started || false
  });

  // Ensure directory follows the canonical runtime id after upsert conflict resolution.
  const canonicalSnapshotDir = resolveRuntimeSessionSnapshotDir(input.storagePath, row.runtimeSessionId);
  if (canonicalSnapshotDir !== row.snapshotDir) {
    ensureRuntimeSnapshotDir(canonicalSnapshotDir);
    row = updateRuntimeSession(row.runtimeSessionId, {
      snapshotDir: canonicalSnapshotDir,
      cwd: input.cwd,
      authMode: input.auth.mode
    }) || row;
  }

  let recovered = false;
  let managerRecord = getRuntimeManager(row.runtimeSessionId);
  if (managerRecord?.manager.isClosed()) {
    // The conversation's process exited and its link stopped following: a restart needs a fresh link.
    destroyRuntimeManager(row.runtimeSessionId);
    managerRecord = undefined;
  }
  const hostKeepsRunning = row.hostOwned && (isLiveState(row.hostState) || row.hostState === "paused");
  if (!managerRecord && row.status === "active" && !hostKeepsRunning) {
    row = updateRuntimeSession(row.runtimeSessionId, {
      status: runtimeStatusForDetached(row.status),
      authMode: input.auth.mode
    }) || row;
    recovered = row.started;
  }

  let attached = getRuntimeManager(row.runtimeSessionId);
  if (!attached) {
    const manager = input.createManager({
      resumeSessionId: row.claudeSessionId,
      snapshotDir: row.snapshotDir,
      runtimeSessionId: row.runtimeSessionId
    });
    attached = attachRuntimeManager({
      runtimeSessionId: row.runtimeSessionId,
      manager,
      started: false
    });
    if (row.status === "active") {
      // A conversation the host kept running across an app restart is "recovered" too: the page replays it.
      recovered = row.started;
    }
  }

  const hydrated: RuntimeSessionHydrated = {
    runtimeSessionId: row.runtimeSessionId,
    userId: row.userId,
    projectId: row.projectId,
    appSessionId: row.appSessionId,
    tabId: row.tabId,
    status: row.status,
    started: attached.started,
    claudeSessionId: row.claudeSessionId,
    auth: input.auth,
    cwd: row.cwd,
    snapshotDir: row.snapshotDir,
    manager: attached.manager,
    recovered
  };

  writeMeta({
    snapshotDir: hydrated.snapshotDir,
    runtimeSessionId: hydrated.runtimeSessionId,
    userId: hydrated.userId,
    projectId: hydrated.projectId,
    appSessionId: hydrated.appSessionId,
    tabId: hydrated.tabId,
    cwd: hydrated.cwd,
    authMode: input.auth.mode,
    status: hydrated.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

  return hydrated;
}

export function markRuntimeSessionStarted(runtimeSessionId: string): void {
  const at = nowIso();
  markRuntimeManagerStarted(runtimeSessionId, true);
  updateRuntimeSession(runtimeSessionId, {
    status: "active",
    started: true,
    lastActivityAt: at
  });
}

export function markRuntimeSessionStopped(runtimeSessionId: string): void {
  markRuntimeManagerStarted(runtimeSessionId, false);
}

/** A conversation whose process is gone waits for nothing. */
function dropRequestsIfNotRunning(runtimeSessionId: string): void {
  if (!isLiveState(getRuntimeSessionById(runtimeSessionId)?.hostState)) dropPermissionRequests(runtimeSessionId);
}

export function endRuntimeSession(runtimeSessionId: string): void {
  dropRequestsIfNotRunning(runtimeSessionId);
  updateRuntimeSession(runtimeSessionId, {
    status: "ended",
    lastActivityAt: nowIso()
  });
  destroyRuntimeManager(runtimeSessionId);
}

export function markRuntimeSessionDetached(runtimeSessionId: string): void {
  dropRequestsIfNotRunning(runtimeSessionId);
  updateRuntimeSession(runtimeSessionId, {
    status: "detached",
    lastActivityAt: nowIso()
  });
  destroyRuntimeManager(runtimeSessionId);
}

export function touchRuntimeSessionActivity(runtimeSessionId: string): void {
  touchRuntimeSession(runtimeSessionId);
}

export function persistPermissionRequest(runtimeSessionId: string, request: ClaudePermissionRequest): void {
  // The input is not stored here: it is read in the conversation only.
  upsertPermissionRequest({
    runtimeSessionId,
    toolUseId: request.toolUseId,
    toolName: request.toolName,
    input: {}
  });
}

/**
 * What the app does with an event the host reported. The host already wrote the event to the conversation's log (the
 * replay source); the app records its own side: activity, cost ledger. Safe to repeat (the ledger entry is updated in place).
 */
export function persistRuntimeEvent(runtimeSessionId: string, event: ClaudeEvent): void {
  const row = getRuntimeSessionById(runtimeSessionId);
  if (!row) {
    return;
  }
  touchRuntimeSession(runtimeSessionId);
  if (event.type === "result" && typeof event.totalCostUsd === "number" && event.totalCostUsd > 0) {
    // The CLI reports cumulative spend for the process; keep one ledger entry per runtime session, updated in place.
    const started = row.appSessionId ? getSessionById(row.appSessionId)?.agentModel : undefined;
    recordClaudeUsage({
      id: `usage-rs-${runtimeSessionId}`,
      projectId: row.projectId,
      source: "session",
      costUsd: event.totalCostUsd,
      refId: row.appSessionId,
      model: started?.model,
      effort: started?.effort
    });
    if (row.appSessionId) noteSessionCost(row.appSessionId);
  }
}

/** Building has no spending cap, so a person is told once when a session's agent has cost this much. */
export const SESSION_COST_NOTICE_USD = 40;

/** A notice only: the session goes on, and nothing reads the notice to hold work back. */
function noteSessionCost(appSessionId: string): void {
  const session = getSessionById(appSessionId);
  if (!session || session.costNoticeAt) return;
  const spent = listClaudeUsage(session.projectId, "").reduce((sum, entry) => (entry.source === "session" && entry.refId === appSessionId ? sum + entry.costUsd : sum), 0);
  if (spent < SESSION_COST_NOTICE_USD) return;
  patchSession(appSessionId, { costNoticeAt: nowIso() });
  createAttentionItem({
    projectId: session.projectId,
    severity: "info",
    title: `Session ${appSessionId} has cost more than $${SESSION_COST_NOTICE_USD}`,
    detail: `Its agent has cost $${spent.toFixed(2)} so far. The session goes on; this notice stops nothing and comes once a session.`,
    recommendation: "Open the session to see what it is working on. You can stop it there.",
    link: `/projects/${session.projectId}/sessions/${appSessionId}`
  });
}

export function updateRuntimeClaudeSessionId(runtimeSessionId: string, claudeSessionId?: string): void {
  if (!claudeSessionId) {
    return;
  }
  updateRuntimeSession(runtimeSessionId, {
    claudeSessionId,
    lastActivityAt: nowIso()
  });
}
