import type { Session } from "./types";

/** Success rate (0-100) = completed / (completed + failed); null if no session has finished. */
export function computeSessionSuccessRate(sessions: Pick<Session, "status" | "closedReason">[]): number | null {
  let completed = 0;
  let failed = 0;
  for (const session of sessions) {
    if (session.status === "completed") completed += 1;
    else if (session.status === "failed" && !session.closedReason) failed += 1;
  }
  return successRate(completed, failed);
}

/** The same rate from counts, for callers that do not load the sessions. */
export function successRate(completed: number, failed: number): number | null {
  const finished = completed + failed;
  return finished === 0 ? null : (completed / finished) * 100;
}

export function formatSessionSuccessRate(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate)}%`;
}
