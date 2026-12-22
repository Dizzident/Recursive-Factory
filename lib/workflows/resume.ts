/** Start-up: install the templates, attach work in progress, and keep the schedules in step. Idempotent. */
import { getLogger } from "@/lib/logging/logger";
import { listPlaybooks } from "@/lib/mock-db";
import { startWorkflowController } from "@/lib/workflows/controller";
import { attachInFlightSessions } from "@/lib/workflows/delivery";
import { syncWorkflowSchedules } from "@/lib/workflows/schedule";
import { installWorkflows } from "@/lib/workflows/store";
import { DAILY_CYCLE } from "@/lib/workflows/templates";

const logger = getLogger("workflows.resume");

export function installWorkflowTemplates(): number {
  return installWorkflows((projectId, templateKey, templateDefault) =>
    templateKey === DAILY_CYCLE ? listPlaybooks({ projectIds: [projectId] }).some((playbook) => playbook.templateKey === "daily-orchestrator" && playbook.enabled) : templateDefault
  );
}

export function startWorkflows(): void {
  const installed = installWorkflowTemplates();
  const attached = attachInFlightSessions();
  syncWorkflowSchedules();
  startWorkflowController();
  if (installed || attached) logger.info("workflows initialised", { installed, attached });
}
