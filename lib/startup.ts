import { runClaudeAutoUpdateJob } from "@/lib/claude/auto-update-job";
import { processBootTimeIso } from "@/lib/claude/background-jobs";
import { failInterruptedInvestigations } from "@/lib/claude/investigation";
import { recoverPendingReflections } from "@/lib/claude/session-reflection";
import { getLogger } from "@/lib/logging/logger";
import { failOrphanedPlaybookRuns, seedPlaybookTemplates } from "@/lib/mock-db";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import { ensureSchedulerStarted, registerJob } from "@/lib/scheduler";

// Shared across module copies: the instrumentation hook starts the runtime at boot, pages and routes call it again.
const globalStartup = globalThis as typeof globalThis & { __rfRuntimeStarted?: boolean };
const logger = getLogger("startup");

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

export function ensureApplicationRuntimeStarted(): void {
  if (globalStartup.__rfRuntimeStarted || isTestRuntime()) {
    return;
  }
  globalStartup.__rfRuntimeStarted = true;
  logger.info("application runtime startup");

  registerJob({
    key: "claude_auto_update",
    scheduleKind: "daily_midnight",
    isEnabled: (settings) => settings.claudeAutoUpdateEnabled,
    run: () => runClaudeAutoUpdateJob()
  });
  // Playbook templates exist once the Recursive Factory project does; each enabled cron playbook is a scheduler job.
  const seededPlaybooks = seedPlaybookTemplates();
  const orphanedPlaybookRuns = failOrphanedPlaybookRuns(processBootTimeIso());
  const playbookJobs = syncPlaybookSchedules();
  if (seededPlaybooks || orphanedPlaybookRuns) {
    logger.info("playbooks initialised", { seededPlaybooks, orphanedPlaybookRuns, ...playbookJobs });
  }
  ensureSchedulerStarted();

  // Background Claude jobs live in-process; recover what a restart interrupted.
  const requeuedReflections = recoverPendingReflections();
  const interruptedInvestigations = failInterruptedInvestigations();
  if (requeuedReflections || interruptedInvestigations) {
    logger.info("background jobs recovered", { requeuedReflections, interruptedInvestigations });
  }
}
