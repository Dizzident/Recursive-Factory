/**
 * How many tasks the owners' own reviews may add to a project's queue in one day (UTC): the scheduled runs of owner
 * playbooks and the daily owners' review together. A review a person started is neither limited nor counted.
 */
import { ownerTasksFiledKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";

export const DEFAULT_OWNER_TASKS_PER_DAY = 5;

/** RF_OWNER_TASKS_PER_DAY: a whole number, 0 or more; anything else is the default. */
export function ownerTasksPerDay(env: NodeJS.ProcessEnv = process.env): number {
  const text = env.RF_OWNER_TASKS_PER_DAY?.trim() ?? "";
  return /^\d{1,4}$/.test(text) ? Number(text) : DEFAULT_OWNER_TASKS_PER_DAY;
}

const dayOf = (now: Date) => now.toISOString().slice(0, 10);

function filedToday(projectId: string, now: Date): number {
  try {
    const stored = JSON.parse(readMetadataValue(ownerTasksFiledKey(projectId)) || "null") as { day?: string; count?: number } | null;
    return stored?.day === dayOf(now) && Number.isSafeInteger(stored.count) ? stored.count! : 0;
  } catch {
    return 0;
  }
}

export function ownerTasksLeft(projectId: string, now: Date = new Date()): number {
  return Math.max(0, ownerTasksPerDay() - filedToday(projectId, now));
}

export function countOwnerTask(projectId: string, now: Date = new Date()): void {
  writeMetadataValue(ownerTasksFiledKey(projectId), JSON.stringify({ day: dayOf(now), count: filedToday(projectId, now) + 1 }));
}
