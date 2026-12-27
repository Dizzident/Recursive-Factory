import { findDecisionByKey, getProjectMaxParallelSessions, getSystemSettings, listAllProjects, listSessionsForProject } from "@/lib/mock-db";
import { firstConflict } from "@/lib/dispatch/areas";
import { clampToGlobalCap } from "@/lib/parallel/limits";
import type { Session } from "@/lib/types";

// A start is async (worktree, auth): until the session is `executing` its slot is held here, so two starts that run
// at the same moment cannot both take the last slot. Shared across module copies.
const globalCapacity = globalThis as typeof globalThis & { __rfReservedSlots?: Set<string>; __rfReservedSince?: Map<string, string> };
const reserved = (globalCapacity.__rfReservedSlots ??= new Set<string>());
// When each start began, for the Dashboard only; nothing decides on it.
const reservedSince = (globalCapacity.__rfReservedSince ??= new Map<string, string>());

export function reserveSlot(sessionId: string): void {
  reserved.add(sessionId);
  if (!reservedSince.has(sessionId)) reservedSince.set(sessionId, new Date().toISOString());
}

export function releaseSlot(sessionId: string): void {
  reserved.delete(sessionId);
  reservedSince.delete(sessionId);
}

/** When the start of this session began, while its slot is held (read by the Dashboard). */
export function slotReservedSince(sessionId: string): string | undefined {
  return reserved.has(sessionId) ? reservedSince.get(sessionId) : undefined;
}

export function isSlotReserved(sessionId: string): boolean {
  return reserved.has(sessionId);
}

// Planning a batch is async too and no session exists yet: its slot is counted here until the session is created.
const globalPlanning = globalThis as typeof globalThis & { __rfPlanningSlots?: Map<string, number> };
const planning = (globalPlanning.__rfPlanningSlots ??= new Map<string, number>());

export function reservePlanning(projectId: string): void {
  planning.set(projectId, (planning.get(projectId) ?? 0) + 1);
}

export function releasePlanning(projectId: string): void {
  const left = (planning.get(projectId) ?? 0) - 1;
  if (left > 0) planning.set(projectId, left);
  else planning.delete(projectId);
}

/** Planning slots this project holds now: batches whose session does not exist yet, in this process (read by the Dashboard). */
export function planningSlotsHeld(projectId: string): number {
  return planning.get(projectId) ?? 0;
}

export function resetReservedSlotsForTests(): void {
  reserved.clear();
  reservedSince.clear();
  planning.clear();
}

/**
 * A session holds a slot while its agent works, or while its start is in progress. An executing session whose agent has
 * finished its turn (waiting for checks, owner review or a person's decision) uses nothing: counting it kept the factory
 * at "4 of 4" with no agent running. If it is sent back to work, it may briefly run above the limit.
 */
export function holdsSlot(session: Pick<Session, "id" | "status"> & { agentTurn?: Session["agentTurn"] }): boolean {
  return (session.status === "executing" && session.agentTurn?.state !== "idle") || reserved.has(session.id);
}

/** Sessions of one project whose agent is working (or starting). */
export function runningSessions(projectId: string, exceptSessionId?: string): Session[] {
  return listSessionsForProject(projectId).filter((session) => session.id !== exceptSessionId && holdsSlot(session));
}

/** Executing (or starting) sessions, working or finished: their changes are not merged yet, so their areas still count. */
export function activeSessions(projectId: string, exceptSessionId?: string): Session[] {
  return listSessionsForProject(projectId).filter((session) => session.id !== exceptSessionId && (session.status === "executing" || reserved.has(session.id)));
}

/** A planned autopilot session that has not started. */
function plannedNotStarted(session: Session): boolean {
  return Boolean(session.dispatchedTaskIds?.length) && (session.status === "approved" || session.status === "refining");
}

/** Its plan waits for a person's decision. */
export function planWaitsForPerson(session: Pick<Session, "id" | "projectId">): boolean {
  return findDecisionByKey(session.projectId, `plan:${session.id}`)?.status === "open";
}

/** A planned session that cannot start because an unmerged session changes the same code. */
function waitsForArea(session: Session, active: readonly Session[]): boolean {
  const areas = session.areas ?? [];
  return areas.length > 0 && firstConflict(areas, active.filter((other) => other.id !== session.id).map((other) => other.areas ?? [])) !== undefined;
}

/**
 * Sessions whose areas new batches must avoid: running, plus autopilot sessions that are planned but not started
 * (waiting for a slot or an area), except plans that wait for a person.
 */
export function sessionsHoldingAreas(projectId: string, exceptSessionId?: string): Session[] {
  return listSessionsForProject(projectId).filter(
    (session) => session.id !== exceptSessionId && (holdsSlot(session) || (plannedNotStarted(session) && !planWaitsForPerson(session)))
  );
}

/**
 * Sessions the dispatcher counts against the limit when planning: running, plus planned sessions that can start. A plan
 * waiting for a person does not count: four such plans held every slot overnight and nothing else ran. Nor does a plan
 * waiting for another session's area: five of them held every slot while one agent worked (2026-12-22). Both kinds are
 * capped instead (`WAITING_PLANS_PER_SLOT`).
 */
export function inFlightSessions(projectId: string, exceptSessionId?: string): Session[] {
  const active = activeSessions(projectId);
  return sessionsHoldingAreas(projectId, exceptSessionId).filter((session) => holdsSlot(session) || !waitsForArea(session, active));
}

/** Planned sessions that wait for another session working on the same code. */
export function plansWaitingForArea(projectId: string): Session[] {
  const active = activeSessions(projectId);
  return listSessionsForProject(projectId).filter((session) => !holdsSlot(session) && plannedNotStarted(session) && !planWaitsForPerson(session) && waitsForArea(session, active));
}

/** Planned sessions whose plan waits for a person. */
export function plansWaitingForPerson(projectId: string): Session[] {
  return listSessionsForProject(projectId).filter((session) => !holdsSlot(session) && plannedNotStarted(session) && planWaitsForPerson(session));
}

/**
 * How many plans may wait for a person, and separately for another session's area, per slot, before no new batch is
 * planned: questions must not pile up unread, and plans must not pile up behind one busy area.
 */
export const WAITING_PLANS_PER_SLOT = 2;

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
  const inFlight = inFlightSessions(projectId).length + (planning.get(projectId) ?? 0);
  const globalPlanned = [...planning.values()].reduce((total, count) => total + count, 0);
  const globalInFlight = listAllProjects().reduce((total, project) => total + inFlightSessions(project.id).length, 0) + globalPlanned;
  const limit = effectiveSessionLimit(projectId);
  if (plansWaitingForPerson(projectId).length >= limit * WAITING_PLANS_PER_SLOT) return 0;
  if (plansWaitingForArea(projectId).length >= limit * WAITING_PLANS_PER_SLOT) return 0;
  return Math.max(0, Math.min(limit - inFlight, globalCap - globalInFlight));
}

export function describeCapacityShortfall(capacity: Capacity): string {
  if (capacity.projectRunning >= capacity.projectLimit) {
    return `This project is already running ${capacity.projectRunning} of ${capacity.projectLimit} sessions at once.`;
  }
  return `All projects together are already running ${capacity.globalRunning} of ${capacity.globalCap} sessions at once.`;
}

