import { backoffDelayMs } from "@/lib/agent-host/client";
import { isUpdateQuiesced } from "@/lib/host-updater/quiesce";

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

/**
 * False while the backoff window after an unreachable host is still open, and while the host updater asks the app to
 * start nothing new (lib/host-updater/quiesce.ts): recovery and the dispatcher then resume and start nothing.
 */
export function mayAttemptHostWork(now: number = Date.now()): boolean {
  return now >= state().nextAttemptAt && !isUpdateQuiesced(now);
}

export function hostBackoffSnapshot(): { failures: number; nextAttemptAt: number } {
  return { ...state() };
}

/** Longer than a drain and the replacement of the host take; a forgotten drain must not leave finished work unseen. */
const MAX_DRAIN_MS = 30 * 60_000;
const globalDrain = globalThis as typeof globalThis & { __rfHostDrainingSince?: number };

/** What the host last said about itself (each reconcile pass). While it is replaced nothing is said, and it still counts. */
export function noteHostDraining(draining: boolean, now: number = Date.now()): void {
  globalDrain.__rfHostDrainingSince = draining ? (globalDrain.__rfHostDrainingSince ?? now) : undefined;
}

/**
 * True while the agent host is being updated and takes no message, for at most half an hour, and while the host updater
 * asks the app to start nothing new: no new check of finished work starts, so none sends work back to an agent.
 */
export function isHostDraining(now: number = Date.now()): boolean {
  const since = globalDrain.__rfHostDrainingSince;
  return (since !== undefined && now - since < MAX_DRAIN_MS) || isUpdateQuiesced(now);
}

export function resetHostBackoffForTests(): void {
  globalDrain.__rfHostDrainingSince = undefined;
  globalState.__rfHostBackoff = { failures: 0, nextAttemptAt: 0 };
}
