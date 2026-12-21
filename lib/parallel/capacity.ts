import { getProjectMaxParallelSessions, getSystemSettings, listAllProjects, listSessionsForProject } from "@/lib/mock-db";
import { clampToGlobalCap } from "@/lib/parallel/limits";
import type { Session } from "@/lib/types";

/** A session holds a slot while its agent works (or is about to): executing, or approved and waiting to start. */
export function holdsSlot(session: Pick<Session, "status" | "autoStart">): boolean {
  return session.status === "executing";
}

/** Executing sessions of one project. */
export function runningSessions(projectId: string, exceptSessionId?: string): Session[] {
  return listSessionsForProject(projectId).filter((session) => session.id !== exceptSessionId && holdsSlot(session));
}

/** Executing sessions of every project (they share one Claude subscription). */
export function runningSessionCount(): number {
  return listAllProjects().reduce((total, project) => total + runningSessions(project.id).length, 0);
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
  /** How many more sessions of the project may start right now. */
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
