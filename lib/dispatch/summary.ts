/** What the project page shows about the dispatcher. */
import { isHeld, isPlanTimeoutHold, queuedTasksFor } from "@/lib/autonomy/dispatcher";
import { REASON_TEXT } from "@/lib/dispatch/cadence";
import { readDispatcherStatus } from "@/lib/dispatch/status";
import { getSystemSettings } from "@/lib/mock-db";

export interface DispatcherSummary {
  queueDepth: number;
  heldCount: number;
  schedulerOff: boolean;
  nextCheckAt?: string;
  lastCheckAt?: string;
  reason?: string;
}

export function buildDispatcherSummary(projectId: string): DispatcherSummary {
  const status = readDispatcherStatus(projectId);
  const queued = queuedTasksFor(projectId);
  const held = queued.filter((task) => isHeld(task));
  const timeoutNote = held.some(isPlanTimeoutHold) ? "Planning timed out for queued work." : undefined;
  return {
    queueDepth: queued.length,
    heldCount: held.length,
    schedulerOff: !getSystemSettings().schedulerEnabled,
    nextCheckAt: status?.nextCheckAt,
    lastCheckAt: status?.lastCheckAt,
    reason: [status && REASON_TEXT[status.code], timeoutNote].filter(Boolean).join(" ") || undefined
  };
}
