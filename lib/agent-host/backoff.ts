import { backoffDelayMs } from "@/lib/agent-host/client";

/**
 * Shared retry pacing for the app's background work (autopilot recovery, dispatcher) while the agent host is
 * unreachable: each consecutive failure doubles the wait (1 min, 2, 4 ... 15), and the first success resets it. Nothing is
 * dropped while the host is away: the work stays queued and the next allowed attempt picks it up.
 */
const BASE_MS = 60_000;
const MAX_MS = 15 * 60_000;

interface BackoffState {
  failures: number;
  nextAttemptAt: number;
}

const globalState = globalThis as typeof globalThis & { __rfHostBackoff?: BackoffState };

function state(): BackoffState {
  return (globalState.__rfHostBackoff ??= { failures: 0, nextAttemptAt: 0 });
}

export function noteHostUnreachable(now: number = Date.now()): number {
  const current = state();
  const delay = backoffDelayMs(current.failures, BASE_MS, MAX_MS);
  current.failures += 1;
  current.nextAttemptAt = now + delay;
  return delay;
}

export function noteHostReachable(): void {
  const current = state();
  current.failures = 0;
  current.nextAttemptAt = 0;
}

/** False while the backoff window after an unreachable host is still open. */
export function mayAttemptHostWork(now: number = Date.now()): boolean {
  return now >= state().nextAttemptAt;
}

export function hostBackoffSnapshot(): { failures: number; nextAttemptAt: number } {
  return { ...state() };
}

export function resetHostBackoffForTests(): void {
  globalState.__rfHostBackoff = { failures: 0, nextAttemptAt: 0 };
}
