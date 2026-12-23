/**
 * In-memory state of lib/claude/permission-requests.ts, on `globalThis` because the server bundles can hold several
 * copies of a module. It imports nothing, so test setup can reset it without loading the app before a test's mocks.
 */

/** How long after a request (or after the last browser leaves) before the owner is asked: a page reload is not one. */
export const PERMISSION_GRACE_MS = 10_000;

interface PermissionState {
  /** Open browser streams per conversation. */
  browsers: Map<string, number>;
  timers: Map<string, NodeJS.Timeout>;
  /** Requests whose answer is being sent right now. */
  inFlight: Set<string>;
  delivered: Set<string>;
  graceMs: number;
}

const globals = globalThis as typeof globalThis & { __rfPermissionRequests?: PermissionState };

export function permissionState(): PermissionState {
  globals.__rfPermissionRequests ??= { browsers: new Map(), timers: new Map(), inFlight: new Set(), delivered: new Set(), graceMs: PERMISSION_GRACE_MS };
  return globals.__rfPermissionRequests;
}

export function resetPermissionRequestsForTests(): void {
  for (const timer of globals.__rfPermissionRequests?.timers.values() ?? []) clearTimeout(timer);
  delete globals.__rfPermissionRequests;
}
