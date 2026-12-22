import { getLogger } from "@/lib/logging/logger";
import { getPlaybook, listPlaybooks } from "@/lib/mock-db";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import { listRegisteredJobKeys, listScheduledJobStatuses, registerJob, unregisterJob } from "@/lib/scheduler";
import { playbooksScheduledByWorkflows } from "@/lib/workflows/schedule";

const logger = getLogger("playbooks.schedule");
export const PLAYBOOK_JOB_PREFIX = "playbook:";

/**
 * Makes the scheduler's registry and stored schedules match the stored playbooks: one cron job per enabled cron playbook,
 * jobs of disabled, edited-away or deleted playbooks removed. Stored `playbook:` rows left by an earlier process are
 * removed too (the registry is empty after a restart); run history is kept. Cheap and idempotent; call it after every change.
 */
export function syncPlaybookSchedules(): { registered: number; removed: number } {
  const desired = new Map<string, string>();
  const inCycle = playbooksScheduledByWorkflows();
  for (const playbook of listPlaybooks()) {
    if (playbook.enabled && !inCycle.has(playbook.id) && playbook.trigger.kind === "cron" && playbook.trigger.cron) {
      desired.set(`${PLAYBOOK_JOB_PREFIX}${playbook.id}`, playbook.trigger.cron);
    }
  }

  let removed = 0;
  const known = new Set([...listRegisteredJobKeys(), ...listScheduledJobStatuses().map((job) => job.jobKey)]);
  for (const key of known) {
    if (key.startsWith(PLAYBOOK_JOB_PREFIX) && !desired.has(key)) {
      unregisterJob(key);
      removed += 1;
    }
  }

  for (const [key, cron] of desired) {
    const playbookId = key.slice(PLAYBOOK_JOB_PREFIX.length);
    registerJob({
      key,
      scheduleKind: "cron",
      cronExpression: cron,
      isEnabled: () => Boolean(getPlaybook(playbookId)?.enabled),
      run: async () => {
        const started = startPlaybookRun(playbookId, { trigger: "schedule" });
        if (started.ok) {
          return { status: "success", output: `Queued playbook run ${started.run.id}.` };
        }
        // An overlapping run is not an error: the previous one is still working.
        const level = started.reason === "already_running" ? "info" : "warn";
        logger[level]("scheduled playbook run not started", { playbookId, reason: started.reason });
        return started.reason === "already_running"
          ? { status: "success", output: "Skipped: the previous run is still in progress." }
          : { status: "failed", error: `Could not start the run (${started.reason}).` };
      }
    });
  }
  return { registered: desired.size, removed };
}
