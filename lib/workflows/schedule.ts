/** Which playbook crons the daily cycle replaces, and the scheduler jobs of cron-triggered workflows. */
import { getLogger } from "@/lib/logging/logger";
import { listPlaybooks } from "@/lib/mock-db";
import { listRegisteredJobKeys, registerJob, unregisterJob } from "@/lib/scheduler";
import { DAILY_CYCLE } from "@/lib/workflows/templates";
import { getDefinitionById, listStoredDefinitions } from "@/lib/workflows/store";
import { startFromTrigger } from "@/lib/workflows/triggers";
import type { WorkflowDefinition } from "@/lib/workflows/types";

const logger = getLogger("workflows.schedule");
export const WORKFLOW_JOB_PREFIX = "workflow:";

/** The daily cycle runs only while the Daily Orchestrator itself is switched on. */
export function isWorkflowActive(definition: WorkflowDefinition): boolean {
  if (!definition.enabled) return false;
  if (definition.templateKey !== DAILY_CYCLE) return true;
  return listPlaybooks({ projectIds: [definition.projectId] }).some((playbook) => playbook.templateKey === "daily-orchestrator" && playbook.enabled);
}

/** Once a day: fixed minute and hour, every day. More frequent monitors keep their own schedule as well. */
const DAILY_CRON = /^\s*\d+\s+\d+\s+\*\s+\*\s+\*\s*$/;

/** Playbooks whose own daily cron is replaced by an active daily cycle. */
export function playbooksScheduledByWorkflows(): Set<string> {
  const covered = new Set<string>();
  for (const definition of listStoredDefinitions()) {
    if (definition.templateKey !== DAILY_CYCLE || !isWorkflowActive(definition) || !definition.triggers.some((trigger) => trigger.kind === "cron")) continue;
    const members = new Set(definition.steps.filter((step) => step.uses === "playbook").map((step) => step.params?.templateKey));
    for (const playbook of listPlaybooks({ projectIds: [definition.projectId] })) {
      if (members.has(playbook.templateKey) && playbook.trigger.kind === "cron" && DAILY_CRON.test(playbook.trigger.cron ?? "")) covered.add(playbook.id);
    }
  }
  return covered;
}

export function syncWorkflowSchedules(): { registered: number; removed: number } {
  const desired = new Map<string, { id: string; cron: string }>();
  for (const definition of listStoredDefinitions()) {
    if (!definition.enabled) continue;
    definition.triggers.forEach((trigger, index) => {
      if (trigger.kind === "cron") desired.set(`${WORKFLOW_JOB_PREFIX}${definition.id}:${index}`, { id: definition.id, cron: trigger.cron });
    });
  }
  let removed = 0;
  for (const key of listRegisteredJobKeys()) {
    if (key.startsWith(WORKFLOW_JOB_PREFIX) && !desired.has(key)) {
      unregisterJob(key);
      removed += 1;
    }
  }
  for (const [key, { id, cron }] of desired) {
    registerJob({
      key,
      scheduleKind: "cron",
      cronExpression: cron,
      isEnabled: () => {
        const definition = getDefinitionById(id);
        return Boolean(definition && isWorkflowActive(definition));
      },
      run: async () => {
        const definition = getDefinitionById(id);
        if (!definition) return { status: "failed", error: "The workflow no longer exists." };
        // One run per scheduled minute, however often the job is called.
        const run = startFromTrigger(definition, "cron", `cron:${new Date().toISOString().slice(0, 16)}`);
        logger.info("scheduled workflow", { projectId: definition.projectId, workflowId: id, runId: run?.id });
        return { status: "success", output: run ? `Workflow run ${run.id}.` : "Not started." };
      }
    });
  }
  return { registered: desired.size, removed };
}
