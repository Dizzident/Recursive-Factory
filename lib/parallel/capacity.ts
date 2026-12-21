import { getProjectMaxParallelSessions, getSystemSettings, listAllProjects, listSessionsForProject } from "@/lib/mock-db";
import { clampToGlobalCap } from "@/lib/parallel/limits";
import type { Session } from "@/lib/types";

// A start is async (worktree, auth): until the session is `executing` its slot is held here, so two starts that run
// at the same moment cannot both take the last slot. Shared across module copies.
const globalCapacity = globalThis as typeof globalThis & { __rfReservedSlots?: Set<string> };
const reserved = (globalCapacity.__rfReservedSlots ??= new Set<string>());

export function reserveSlot(sessionId: string): void {
  reserved.add(sessionId);
}

export function releaseSlot(sessionId: string): void {
  reserved.delete(sessionId);
}

export function resetReservedSlotsForTests(): void {
  reserved.clear();
}

/** A session holds a slot while its agent works, or while its start is in progress. */
export function holdsSlot(session: Pick<Session, "id" | "status">): boolean {
  return session.status === "executing" || reserved.has(session.id);
}

/** Executing (or starting) sessions of one project. */
export function runningSessions(projectId: string, exceptSessionId?: string): Session[] {
  return listSessionsForProject(projectId).filter((session) => session.id !== exceptSessionId && holdsSlot(session));
}

/**
 * Sessions the dispatcher counts as taking part in the project's work: running, plus autopilot sessions that are
 * planned but not started (waiting for a slot or for the plan to be approved). New batches are not planned past the limit.
 */
export function inFlightSessions(projectId: string, exceptSessionId?: string): Session[] {
  return listSessionsForProject(projectId).filter(
    (session) =>
      session.id !== exceptSessionId &&
      (holdsSlot(session) || (Boolean(session.dispatchedTaskIds?.length) && (session.status === "approved" || session.status === "refining" || session.status === "pending_input")))
  );
}

/** The project's limit, never above the global cap. Evaluated at dispatch time, so lowering the cap applies at once. */
export function effectiveSessionLimit(projectId: string): number {
  return clampToGlobalCap(getProjectMaxParallelSessions(projectId), getSystemSettings().globalMaxParallelSessions);
}

export interface Capacity {
  projectLimit: number;
  globalCap: number;
  projectRunning: number;
  globalRunning: number;
  /** How many more sessions of the project may start running right now. */
  available: number;
}

export function sessionCapacity(projectId: string, exceptSessionId?: string): Capacity {
  const globalCap = getSystemSettings().globalMaxParallelSessions;
  const projectLimit = effectiveSessionLimit(projectId);
  const projectRunning = runningSessions(projectId, exceptSessionId).length;
  const globalRunning = listAllProjects().reduce((total, project) => total + runningSessions(project.id, exceptSessionId).length, 0);
  return {
    projectLimit,
    globalCap,
    projectRunning,
    globalRunning,
    available: Math.max(0, Math.min(projectLimit - projectRunning, globalCap - globalRunning))
  };
}

/** Slots for planning new batches: like sessionCapacity but counting planned-and-waiting sessions as taken. */
export function planningSlots(projectId: string): number {
  const globalCap = getSystemSettings().globalMaxParallelSessions;
  const inFlight = inFlightSessions(projectId).length;
  const globalInFlight = listAllProjects().reduce((total, project) => total + inFlightSessions(project.id).length, 0);
  return Math.max(0, Math.min(effectiveSessionLimit(projectId) - inFlight, globalCap - globalInFlight));
}

export function describeCapacityShortfall(capacity: Capacity): string {
  if (capacity.projectRunning >= capacity.projectLimit) {
    return `This project is already running ${capacity.projectRunning} of ${capacity.projectLimit} sessions at once.`;
  }
  return `All projects together are already running ${capacity.globalRunning} of ${capacity.globalCap} sessions at once.`;
}

