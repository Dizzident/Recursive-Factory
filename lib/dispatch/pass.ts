/** One dispatcher pass for one project: start what waits, plan what is queued, and say why anything is left. */
import { mayAttemptHostWork } from "@/lib/agent-host/backoff";
import { dispatchProject, nextStartRetry, queuedTasksFor, startBlocker, startProjectWaitingSessions } from "@/lib/autonomy/dispatcher";
import type { DispatchDeps, DispatchResult } from "@/lib/autonomy/dispatcher";
import { listAutopilotProjectIds } from "@/lib/autonomy/policy-store";
import type { ReasonCode } from "@/lib/dispatch/cadence";
import { withProjectLock } from "@/lib/dispatch/lock";
import { usageLimitedUntil } from "@/lib/dispatch/usage-limit";
import { listAttentionItems, listSessionsForProject } from "@/lib/mock-db";
import { roleModelHold } from "@/lib/role-models";
import { sessionCapacity } from "@/lib/parallel/capacity";

export interface PassOutcome {
  code: ReasonCode;
  /** A moment something is known to change (a hold, a limit or a retry delay ends). */
  wakeAt?: Date;
  queueDepth: number;
  result: DispatchResult;
  startedSessionIds: string[];
}

/** Why approved sessions are still waiting, if any. */
function waitingSessionsCode(projectId: string): ReasonCode | undefined {
  const waiting = listSessionsForProject(projectId).filter((session) => session.status === "approved" && session.autoStart);
  if (!waiting.length) return undefined;
  if (usageLimitedUntil()) return "usage_limit";
  if (roleModelHold(projectId, "builder")) return "model_refused";
  if (!mayAttemptHostWork()) return "host_unreachable";
  if (nextStartRetry(projectId)) return "start_failed";
  if (waiting.some((session) => !startBlocker(session))) return "ready";
  return sessionCapacity(projectId).available <= 0 ? "no_free_slot" : "area_conflict";
}

function hasOpenDecision(projectId: string): boolean {
  return listAttentionItems({ status: "open" }).some((item) => item.kind === "decision" && item.projectId === projectId);
}

/** Undefined for a project the autopilot does not work on (deleted, inactive). `force`: a person asked for this pass. */
export function runProjectPass(projectId: string, options: { deps?: DispatchDeps; force?: boolean } = {}): Promise<PassOutcome | undefined> {
  return withProjectLock(projectId, async () => {
    if (!listAutopilotProjectIds().includes(projectId)) {
      return undefined;
    }
    const startedSessionIds = await startProjectWaitingSessions(projectId, options.deps, { force: options.force });
    // The lock is held while batches are chosen, not while they are planned: approved sessions start and the next pass
    // runs while a plan and its owners' review take their minutes.
    const result = await dispatchProject(projectId, options.deps, { outsideLock: true });

    let code: ReasonCode = result.code ?? "nothing_queued";
    if (code === "nothing_queued") {
      code = waitingSessionsCode(projectId) ?? (hasOpenDecision(projectId) ? "decision_pending" : "nothing_queued");
    }
    if (startedSessionIds.length) {
      code = "dispatched";
    }
    const times = [result.until ? new Date(result.until) : undefined, usageLimitedUntil(), nextStartRetry(projectId)].filter((time): time is Date => Boolean(time));
    return {
      code,
      wakeAt: times.length ? new Date(Math.min(...times.map((time) => time.getTime()))) : undefined,
      queueDepth: queuedTasksFor(projectId).length,
      result,
      startedSessionIds
    };
  });
}
