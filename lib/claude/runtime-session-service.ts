import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";

import {
  attachRuntimeManager,
  destroyRuntimeManager,
  getRuntimeManager,
  isRuntimeManagerLive,
  markRuntimeManagerStarted
} from "@/lib/claude/session-store";
import {
  appendRuntimeEvent,
  appendRuntimeStdin,
  appendRuntimeStdout,
  ensureRuntimeSnapshotDir,
  resolveRuntimeSessionSnapshotDir,
  writeRuntimeSnapshotMeta
} from "@/lib/claude/runtime-session-log";
import {
  clearPermissionRequests,
  deletePermissionRequest,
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
import { listSessionsForProject, recordClaudeUsage } from "@/lib/mock-db";
import type { ClaudeRuntimeSessionStatus } from "@/lib/claude/runtime-session-repo";
import type { ClaudeSessionManager } from "@/lib/claude/claude-session";
import type { ClaudeEvent, ClaudePermissionRequest, ClaudeRuntimeAuthInfo } from "@/lib/claude/types";

const SESSION_TTL_MS = 30 * 60 * 1000;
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

function runMaintenance(): void {
  const now = Date.now();
  const activeOrDetached = listRuntimeSessionsByStatuses(["active", "detached"]);
  for (const session of activeOrDetached) {
    if (now - toMs(session.lastActivityAt) <= SESSION_TTL_MS) {
      continue;
    }

    updateRuntimeSession(session.runtimeSessionId, {
      status: "expired",
      lastActivityAt: nowIso()
    });
    destroyRuntimeManager(session.runtimeSessionId);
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

/** True when a Claude process is currently running for the app session (any tab, any user). */
export function hasLiveRuntimeForAppSession(appSessionId: string): boolean {
  return listRuntimeSessionsForAppSession(appSessionId).some((row) => isRuntimeManagerLive(row.runtimeSessionId));
}

/**
 * Tab of the live Claude process of an app session, if any. A browser that opens the session attaches to that process
 * (for example one the autopilot started in the background) instead of starting a second one in the same checkout.
 */
export function findLiveRuntimeTabForAppSession(appSessionId: string, userId: string): string | undefined {
  return listRuntimeSessionsForAppSession(appSessionId).find((row) => row.userId === userId && isRuntimeManagerLive(row.runtimeSessionId))?.tabId;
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
  manager: ClaudeSessionManager;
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
  createManager: (options: { resumeSessionId?: string; snapshotDir: string }) => ClaudeSessionManager;
}): RuntimeSessionHydrated {
  ensureRuntimeSessionMaintenance();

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
  const managerRecord = getRuntimeManager(row.runtimeSessionId);
  if (!managerRecord && row.status === "active") {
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
      snapshotDir: row.snapshotDir
    });
    attached = attachRuntimeManager({
      runtimeSessionId: row.runtimeSessionId,
      manager,
      started: false
    });
    if (row.status === "active") {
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

export function endRuntimeSession(runtimeSessionId: string): void {
  updateRuntimeSession(runtimeSessionId, {
    status: "ended",
    lastActivityAt: nowIso()
  });
  destroyRuntimeManager(runtimeSessionId);
}

export function markRuntimeSessionDetached(runtimeSessionId: string): void {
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
  upsertPermissionRequest({
    runtimeSessionId,
    toolUseId: request.toolUseId,
    toolName: request.toolName,
    input: request.input
  });
}

export function clearPermissionRequestForRuntime(runtimeSessionId: string, toolUseId: string): void {
  deletePermissionRequest(runtimeSessionId, toolUseId);
}

export function clearAllPermissionRequestsForRuntime(runtimeSessionId: string): void {
  clearPermissionRequests(runtimeSessionId);
}

export function persistStdinPayload(runtimeSessionId: string, payload: Record<string, unknown>): void {
  const row = getRuntimeSessionById(runtimeSessionId);
  if (!row) {
    return;
  }
  appendRuntimeStdin(row.snapshotDir, payload);
  touchRuntimeSession(runtimeSessionId);
  if (payload.type === "user") {
    // A message went to the agent: it is working again until its next result.
    noteAgentWorking(row.appSessionId);
  }
}

export function persistStdoutLine(runtimeSessionId: string, rawLine: string): void {
  const row = getRuntimeSessionById(runtimeSessionId);
  if (!row) {
    return;
  }
  appendRuntimeStdout(row.snapshotDir, rawLine);
  touchRuntimeSession(runtimeSessionId);
}

export function persistRuntimeEvent(runtimeSessionId: string, event: ClaudeEvent): void {
  const row = getRuntimeSessionById(runtimeSessionId);
  if (!row) {
    return;
  }
  appendRuntimeEvent(row.snapshotDir, event);
  touchRuntimeSession(runtimeSessionId);
  if (event.type === "result" && typeof event.totalCostUsd === "number" && event.totalCostUsd > 0) {
    // The CLI reports cumulative spend for the process; keep one ledger entry per runtime session, updated in place.
    recordClaudeUsage({
      id: `usage-rs-${runtimeSessionId}`,
      projectId: row.projectId,
      source: "session",
      costUsd: event.totalCostUsd,
      refId: row.appSessionId
    });
  }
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
