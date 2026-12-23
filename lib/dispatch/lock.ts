/**
 * One dispatcher action per project at a time: passes, waiting-session starts and approved decisions queue up here.
 * A pass (`runProjectPass`) and an approved decision plan the batches they choose after the lock is let go
 * (`planOutsideLock` in lib/autonomy/dispatcher.ts); `dispatchProject` without `outsideLock` (`runDispatcherOnce`,
 * tests) still plans while holding it.
 */
const globalLocks = globalThis as typeof globalThis & { __rfDispatchLocks?: Map<string, Promise<unknown>> };
const locks = (globalLocks.__rfDispatchLocks ??= new Map<string, Promise<unknown>>());

export function isProjectLocked(projectId: string): boolean {
  return locks.has(projectId);
}

export function withProjectLock<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(projectId) ?? Promise.resolve();
  const run = previous.then(work, work);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  locks.set(projectId, tail);
  void tail.then(() => {
    if (locks.get(projectId) === tail) {
      locks.delete(projectId);
    }
  });
  return run;
}

export function resetProjectLocksForTests(): void {
  locks.clear();
}
