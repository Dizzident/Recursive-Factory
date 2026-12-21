/**
 * Delays after a failure: doubling from 5 minutes to an hour. Approved sessions whose start failed are remembered in
 * memory, so they are not retried on every pass. Dependency-free (tests reset it).
 */
const FAILURE_BACKOFF_MS = 5 * 60_000;
const MAX_FAILURE_BACKOFF_MS = 60 * 60_000;

const globalStarts = globalThis as typeof globalThis & { __rfStartBackoff?: Map<string, { failures: number; notBefore: number }> };
const starts = (globalStarts.__rfStartBackoff ??= new Map<string, { failures: number; notBefore: number }>());

export function backoffMs(attempt: number): number {
  return Math.min(MAX_FAILURE_BACKOFF_MS, FAILURE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
}

export function noteStartFailure(sessionId: string, now: number = Date.now()): void {
  const failures = (starts.get(sessionId)?.failures ?? 0) + 1;
  starts.set(sessionId, { failures, notBefore: now + backoffMs(failures) });
}

/** Epoch milliseconds before which the session is not started by itself again (0: no delay). */
export function startNotBefore(sessionId: string): number {
  return starts.get(sessionId)?.notBefore ?? 0;
}

export function clearStartFailure(sessionId: string): void {
  starts.delete(sessionId);
}

export function resetStartBackoffForTests(): void {
  starts.clear();
}
