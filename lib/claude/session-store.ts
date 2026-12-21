import type { HostSessionLink } from "@/lib/agent-host/session-link";

/** What the app holds for a conversation: a link to the agent host, which owns the process. */
export type RuntimeManager = HostSessionLink;

interface RuntimeSessionManagerRecord {
  runtimeSessionId: string;
  manager: RuntimeManager;
  started: boolean;
  attachedAt: number;
}

// Shared through globalThis: Next.js can load this module once per server bundle (route handlers vs. pages),
// and every bundle must see the same live Claude processes.
const globalStore = globalThis as typeof globalThis & { __rfRuntimeManagers?: Map<string, RuntimeSessionManagerRecord> };
const runtimeManagersById = (globalStore.__rfRuntimeManagers ??= new Map<string, RuntimeSessionManagerRecord>());

function destroyRecord(record: RuntimeSessionManagerRecord): void {
  record.manager.destroy();
  runtimeManagersById.delete(record.runtimeSessionId);
}

export function attachRuntimeManager(input: { runtimeSessionId: string; manager: RuntimeManager; started?: boolean }): RuntimeSessionManagerRecord {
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

/** True when the link knows the host runs a process for this runtime session (the database row says the same after a restart). */
export function isRuntimeManagerLive(runtimeSessionId: string): boolean {
  return runtimeManagersById.get(runtimeSessionId)?.manager.isRunning() === true;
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
