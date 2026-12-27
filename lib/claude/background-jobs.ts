import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSystemSettings } from "@/lib/mock-db";
import { DEFAULT_BACKGROUND_JOB_CAP, DEFAULT_PLAN_LANE_SIZE } from "@/lib/parallel/limits";

const logger = getLogger("claude.background-jobs");

/**
 * Two lanes. The general lane runs reflections, playbook runs and investigations (cap: the admin setting
 * `backgroundJobCap`). The plan lane is for plan proposals of dispatched sessions: it has its own small capacity
 * (`planLaneSize`), so a plan never waits behind long playbook runs. Within a lane a higher priority runs first.
 */
export type JobLane = "general" | "plan";

export interface EnqueueOptions {
  /** The project the job works for. Project cleanup waits until none of its jobs is queued or running. */
  projectId: string;
  lane?: JobLane;
  /** Higher runs first within its lane; same priority keeps arrival order. Default 0. */
  priority?: number;
}

interface QueuedJob {
  key: string;
  projectId: string;
  lane: JobLane;
  priority: number;
  run: () => Promise<void>;
}

interface JobState {
  queue: QueuedJob[];
  activeKeys: Map<string, { lane: JobLane; projectId: string }>;
  queuedKeys: Set<string>;
}

export interface JobCaps {
  general: number;
  plan: number;
}

// Next.js may instantiate this module once per route bundle; keep one queue per process.
const globalState = globalThis as typeof globalThis & { __rfBackgroundJobs?: JobState; __rfBackgroundJobCaps?: () => JobCaps };
const initialState: JobState = { queue: [], activeKeys: new Map(), queuedKeys: new Set() };
const state = (globalState.__rfBackgroundJobs ??= initialState);
const { queue, activeKeys, queuedKeys } = state;

function fallbackCaps(): JobCaps {
  return { general: DEFAULT_BACKGROUND_JOB_CAP, plan: DEFAULT_PLAN_LANE_SIZE };
}

/** The admin settings, read on every pump so a change applies to the next job that starts. */
function defaultCaps(): JobCaps {
  const settings = getSystemSettings();
  return { general: settings.backgroundJobCap, plan: settings.planLaneSize };
}

/** Overrides where the caps come from (default: the admin settings). For tests. */
export function setBackgroundJobCapsProvider(provider: (() => JobCaps) | undefined): void {
  globalState.__rfBackgroundJobCaps = provider;
}

function currentCaps(): JobCaps {
  try {
    const caps = (globalState.__rfBackgroundJobCaps ?? defaultCaps)();
    return { general: Math.max(1, Math.floor(caps.general)), plan: Math.max(1, Math.floor(caps.plan)) };
  } catch {
    return fallbackCaps();
  }
}

function activeIn(lane: JobLane): number {
  let count = 0;
  for (const active of activeKeys.values()) {
    if (active.lane === lane) {
      count += 1;
    }
  }
  return count;
}

/** Whether another job of the lane could start now. A running job that asks counts itself as running. */
export function hasFreeSlot(lane: JobLane): boolean {
  return activeIn(lane) < currentCaps()[lane];
}

/** When this process started; identical across module instances. Records last touched before this were orphaned by a restart. */
export function processBootTimeIso(): string {
  return new Date(Date.now() - process.uptime() * 1000).toISOString();
}

function nextRunnable(): QueuedJob | undefined {
  const caps = currentCaps();
  let best: QueuedJob | undefined;
  for (const job of queue) {
    if (activeIn(job.lane) >= (job.lane === "plan" ? caps.plan : caps.general)) {
      continue;
    }
    // Strictly greater: among equal priorities the earliest queued job wins.
    if (!best || job.priority > best.priority) {
      best = job;
    }
  }
  return best;
}

function pump(): void {
  for (let job = nextRunnable(); job; job = nextRunnable()) {
    queue.splice(queue.indexOf(job), 1);
    queuedKeys.delete(job.key);
    activeKeys.set(job.key, { lane: job.lane, projectId: job.projectId });
    logger.info("job start", { jobKey: job.key, lane: job.lane, active: activeKeys.size, queued: queue.length });

    void job
      .run()
      .catch((error) => {
        logger.error("job failed", { jobKey: job.key, lane: job.lane, error: serializeError(error) });
      })
      .finally(() => {
        activeKeys.delete(job.key);
        logger.info("job end", { jobKey: job.key, lane: job.lane, active: activeKeys.size, queued: queue.length });
        pump();
      });
  }
}

/**
 * Queues a background job unless one with the same key is already queued or running.
 * Jobs live in this process only: callers must persist enough state to recover after a restart.
 * Returns false when the job was deduplicated.
 */
export function enqueueBackgroundJob(key: string, run: () => Promise<void>, options: EnqueueOptions): boolean {
  if (activeKeys.has(key) || queuedKeys.has(key)) {
    return false;
  }
  queuedKeys.add(key);
  queue.push({ key, projectId: options.projectId, lane: options.lane ?? "general", priority: options.priority ?? 0, run });
  pump();
  return true;
}

/** Runs `work` in the plan lane and resolves with its result (a duplicate key resolves to undefined without running). */
export function runInPlanLane<T>(key: string, projectId: string, work: () => Promise<T>): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const queued = enqueueBackgroundJob(
      key,
      async () => {
        try {
          resolve(await work());
        } catch (error) {
          reject(error);
        }
      },
      { projectId, lane: "plan", priority: 100 }
    );
    if (!queued) {
      resolve(undefined);
    }
  });
}

/** Whether a job of the project is queued or running. */
export function hasProjectJobs(projectId: string): boolean {
  return queue.some((job) => job.projectId === projectId) || [...activeKeys.values()].some((job) => job.projectId === projectId);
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
  globalState.__rfBackgroundJobCaps = undefined;
}

/** Whether a job with this key is queued or running in this process (read by the Dashboard). */
export function backgroundJobState(key: string): "queued" | "running" | undefined {
  return activeKeys.has(key) ? "running" : queuedKeys.has(key) ? "queued" : undefined;
}
