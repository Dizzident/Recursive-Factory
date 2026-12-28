/**
 * Which checks the app runs right now, for the Dashboard only. Kept in memory: a check adds itself when it starts and
 * removes itself in a `finally` when it ends, so after a restart nothing is listed and nothing is claimed. Nothing
 * reads this to decide anything.
 */
export type CheckName = "typecheck" | "tests" | "lint";

export interface RunningCheck {
  projectId: string;
  sessionId?: string;
  check: CheckName;
  /**
   * `turn`: the checks after an agent's turn (lib/autonomy/finished-work.ts); `merge`: those of a merge; `undo`: those of
   * the app's undo of a refused change (`checkUndo`; both lib/integration.ts).
   */
  of: "turn" | "merge" | "undo";
  since: string;
}

const globalChecks = globalThis as typeof globalThis & { __rfRunningChecks?: Map<symbol, RunningCheck> };
const running = (globalChecks.__rfRunningChecks ??= new Map<symbol, RunningCheck>());

/** Lists the check until the returned function is called. */
export function noteCheckRunning(check: Omit<RunningCheck, "since">, now: Date = new Date()): () => void {
  const key = Symbol(check.check);
  running.set(key, { ...check, since: now.toISOString() });
  return () => void running.delete(key);
}

export function runningChecks(projectId: string): RunningCheck[] {
  return [...running.values()].filter((check) => check.projectId === projectId).sort((a, b) => a.since.localeCompare(b.since));
}

/** Runs a check, listed while it runs; removed when it ends, fails or throws. */
export async function whileCheckRuns<T>(check: Omit<RunningCheck, "since">, run: () => Promise<T>): Promise<T> {
  const done = noteCheckRunning(check);
  try {
    return await run();
  } finally {
    done();
  }
}
