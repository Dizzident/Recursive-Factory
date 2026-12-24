/**
 * Which delivery run is planning each task right now, so a second start on the same task ends instead of failing. Kept
 * in memory only: a restart empties it, and a run the restart left behind never blocks new planning.
 */
const globalClaims = globalThis as typeof globalThis & { __rfPlanningClaims?: Map<string, string> };
const claims = (globalClaims.__rfPlanningClaims ??= new Map<string, string>());

const claimKey = (projectId: string, taskId: string) => `${projectId}:${taskId}`;

/** Claims all the tasks for the run, or none: returns the id of another run that already holds one of them. */
export function claimPlanning(projectId: string, taskIds: readonly string[], runId: string): string | undefined {
  const keys = taskIds.map((taskId) => claimKey(projectId, taskId));
  const holder = keys.map((key) => claims.get(key)).find((claimedBy) => claimedBy !== undefined && claimedBy !== runId);
  if (holder) return holder;
  for (const key of keys) claims.set(key, runId);
  return undefined;
}

export function releasePlanningClaims(runId: string): void {
  for (const [key, claimedBy] of claims) {
    if (claimedBy === runId) claims.delete(key);
  }
}
