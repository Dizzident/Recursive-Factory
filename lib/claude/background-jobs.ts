import { getLogger, serializeError } from "@/lib/logging/logger";

const logger = getLogger("claude.background-jobs");

/** Claude runs are heavy; cap how many run at once in this process. */
const MAX_CONCURRENT_JOBS = 2;

interface QueuedJob {
  key: string;
  run: () => Promise<void>;
}

interface JobState {
  queue: QueuedJob[];
  activeKeys: Set<string>;
  queuedKeys: Set<string>;
}

// Next.js may instantiate this module once per route bundle; keep one queue per process.
const globalState = globalThis as typeof globalThis & { __rfBackgroundJobs?: JobState };
const state = (globalState.__rfBackgroundJobs ??= { queue: [], activeKeys: new Set(), queuedKeys: new Set() });
const { queue, activeKeys, queuedKeys } = state;

/** When this process started; identical across module instances. Records last touched before this were orphaned by a restart. */
export function processBootTimeIso(): string {
  return new Date(Date.now() - process.uptime() * 1000).toISOString();
}

function pump(): void {
  while (activeKeys.size < MAX_CONCURRENT_JOBS && queue.length > 0) {
    const job = queue.shift()!;
    queuedKeys.delete(job.key);
    activeKeys.add(job.key);
    logger.info("job start", { jobKey: job.key, active: activeKeys.size, queued: queue.length });

    void job
      .run()
      .catch((error) => {
        logger.error("job failed", { jobKey: job.key, error: serializeError(error) });
      })
      .finally(() => {
        activeKeys.delete(job.key);
        logger.info("job end", { jobKey: job.key, active: activeKeys.size, queued: queue.length });
        pump();
      });
  }
}

/**
 * Queues a background job unless one with the same key is already queued or running.
 * Jobs live in this process only: callers must persist enough state to recover after a restart.
 * Returns false when the job was deduplicated.
 */
export function enqueueBackgroundJob(key: string, run: () => Promise<void>): boolean {
  if (activeKeys.has(key) || queuedKeys.has(key)) {
    return false;
  }
  queuedKeys.add(key);
  queue.push({ key, run });
  pump();
  return true;
}

/** Resolves once every queued and running job has finished. For tests. */
export async function waitForBackgroundJobsForTests(): Promise<void> {
  while (activeKeys.size > 0 || queue.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function resetBackgroundJobsForTests(): void {
  queue.length = 0;
  queuedKeys.clear();
  activeKeys.clear();
}
