import { randomUUID } from "node:crypto";

import type { ClaudePermissionRequest, ClaudeRuntimeAuthInfo } from "@/lib/claude/types";
import { ClaudeSessionManager } from "@/lib/claude/claude-session";

const SESSION_TTL_MS = 30 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

export interface ClaudeRuntimeSession {
  runtimeSessionId: string;
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
  manager: ClaudeSessionManager;
  auth: ClaudeRuntimeAuthInfo;
  lastActivity: number;
  started: boolean;
  claudeSessionId?: string;
  pendingPermissionByToolUseId: Map<string, ClaudePermissionRequest>;
}

const runtimeSessionsById = new Map<string, ClaudeRuntimeSession>();
const runtimeSessionIdByKey = new Map<string, string>();

function compositeKey(input: { userId: string; projectId: string; appSessionId: string; tabId: string }): string {
  return `${input.userId}::${input.projectId}::${input.appSessionId}::${input.tabId}`;
}

function destroyRecord(record: ClaudeRuntimeSession): void {
  record.manager.destroy();
  runtimeSessionsById.delete(record.runtimeSessionId);
  runtimeSessionIdByKey.delete(
    compositeKey({
      userId: record.userId,
      projectId: record.projectId,
      appSessionId: record.appSessionId,
      tabId: record.tabId
    })
  );
}

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const record of runtimeSessionsById.values()) {
    if (now - record.lastActivity > SESSION_TTL_MS) {
      destroyRecord(record);
    }
  }
}, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

export function getOrCreateClaudeRuntimeSession(input: {
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
  create: () => { manager: ClaudeSessionManager; auth: ClaudeRuntimeAuthInfo };
}): ClaudeRuntimeSession {
  const key = compositeKey(input);
  const existingRuntimeId = runtimeSessionIdByKey.get(key);
  if (existingRuntimeId) {
    const existing = runtimeSessionsById.get(existingRuntimeId);
    if (existing) {
      existing.lastActivity = Date.now();
      return existing;
    }
    runtimeSessionIdByKey.delete(key);
  }

  const created = input.create();
  const runtimeSessionId = randomUUID();
  const record: ClaudeRuntimeSession = {
    runtimeSessionId,
    userId: input.userId,
    projectId: input.projectId,
    appSessionId: input.appSessionId,
    tabId: input.tabId,
    manager: created.manager,
    auth: created.auth,
    lastActivity: Date.now(),
    started: false,
    pendingPermissionByToolUseId: new Map<string, ClaudePermissionRequest>()
  };

  runtimeSessionIdByKey.set(key, runtimeSessionId);
  runtimeSessionsById.set(runtimeSessionId, record);
  return record;
}

export function getClaudeRuntimeSession(runtimeSessionId: string): ClaudeRuntimeSession | undefined {
  return runtimeSessionsById.get(runtimeSessionId);
}

export function touchClaudeRuntimeSession(runtimeSessionId: string): void {
  const record = runtimeSessionsById.get(runtimeSessionId);
  if (!record) {
    return;
  }
  record.lastActivity = Date.now();
}

export function destroyClaudeRuntimeSession(runtimeSessionId: string): void {
  const record = runtimeSessionsById.get(runtimeSessionId);
  if (!record) {
    return;
  }
  destroyRecord(record);
}

export function recordPermissionRequest(runtimeSessionId: string, request: ClaudePermissionRequest): void {
  const record = runtimeSessionsById.get(runtimeSessionId);
  if (!record) {
    return;
  }
  record.pendingPermissionByToolUseId.set(request.toolUseId, request);
  record.lastActivity = Date.now();
}

export function clearPermissionRequest(runtimeSessionId: string, toolUseId: string): void {
  const record = runtimeSessionsById.get(runtimeSessionId);
  if (!record) {
    return;
  }
  record.pendingPermissionByToolUseId.delete(toolUseId);
  record.lastActivity = Date.now();
}

export function clearAllPermissionRequests(runtimeSessionId: string): void {
  const record = runtimeSessionsById.get(runtimeSessionId);
  if (!record) {
    return;
  }
  record.pendingPermissionByToolUseId.clear();
  record.lastActivity = Date.now();
}

export function resetClaudeSessionStoreForTests(): void {
  for (const runtimeSessionId of Array.from(runtimeSessionsById.keys())) {
    destroyClaudeRuntimeSession(runtimeSessionId);
  }
}
