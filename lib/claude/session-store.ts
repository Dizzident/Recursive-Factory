import { ClaudeSessionManager } from "@/lib/claude/claude-session";

interface RuntimeSessionManagerRecord {
  runtimeSessionId: string;
  manager: ClaudeSessionManager;
  started: boolean;
  attachedAt: number;
}

const runtimeManagersById = new Map<string, RuntimeSessionManagerRecord>();

function destroyRecord(record: RuntimeSessionManagerRecord): void {
  record.manager.destroy();
  runtimeManagersById.delete(record.runtimeSessionId);
}

export function attachRuntimeManager(input: { runtimeSessionId: string; manager: ClaudeSessionManager; started?: boolean }): RuntimeSessionManagerRecord {
  const existing = runtimeManagersById.get(input.runtimeSessionId);
  if (existing) {
    existing.manager = input.manager;
    existing.started = Boolean(input.started);
    existing.attachedAt = Date.now();
    return existing;
  }

  const created: RuntimeSessionManagerRecord = {
    runtimeSessionId: input.runtimeSessionId,
    manager: input.manager,
    started: Boolean(input.started),
    attachedAt: Date.now()
  };
  runtimeManagersById.set(input.runtimeSessionId, created);
  return created;
}

export function getRuntimeManager(runtimeSessionId: string): RuntimeSessionManagerRecord | undefined {
  return runtimeManagersById.get(runtimeSessionId);
}

export function markRuntimeManagerStarted(runtimeSessionId: string, started: boolean): void {
  const record = runtimeManagersById.get(runtimeSessionId);
  if (!record) {
    return;
  }
  record.started = started;
}

export function destroyRuntimeManager(runtimeSessionId: string): void {
  const record = runtimeManagersById.get(runtimeSessionId);
  if (!record) {
    return;
  }
  destroyRecord(record);
}

export function resetClaudeSessionStoreForTests(): void {
  for (const runtimeSessionId of Array.from(runtimeManagersById.keys())) {
    destroyRuntimeManager(runtimeSessionId);
  }
}
