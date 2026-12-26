import { startHostReconcileLoop } from "@/lib/agent-host/reconcile";
import { runMainMoves } from "@/lib/auto-update/main-move";
import { runAutopilotScan } from "@/lib/autonomy/autopilot";
import { runCiWatch } from "@/lib/ci-watch/watch";
import { runClaudeAutoUpdateJob } from "@/lib/claude/auto-update-job";
import { processBootTimeIso } from "@/lib/claude/background-jobs";
import { failInterruptedInvestigations } from "@/lib/claude/investigation";
import { recoverPendingReflections } from "@/lib/claude/session-reflection";
import { removeLeftoverFolders } from "@/lib/delegate/isolation";
import { isDelegateTrialOnAnywhere, offerToDelegateEverywhere } from "@/lib/delegate/trial";
import { getDispatchController } from "@/lib/dispatch/controller";
import { raiseHostUpdateNotices } from "@/lib/host-updater/notices";
import { getLogger } from "@/lib/logging/logger";
import { runNoticeChecks } from "@/lib/notices/checks";
import { runDiskMaintenance } from "@/lib/maintenance/disk-maintenance";
import { failOrphanedPlaybookRuns, installOwnerTemplatesForAllProjects, seedPlaybookTemplates } from "@/lib/mock-db";
import { failInterruptedPlanJobs } from "@/lib/plan-job";
import { runPendingProjectCleanups } from "@/lib/project-cleanup";
import { reportInstructionsWithoutPerson } from "@/lib/playbooks/builder-instructions";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import { ensureSchedulerStarted, registerJob, unregisterJob } from "@/lib/scheduler";
import { reconcileAllWorktrees } from "@/lib/session-workspace";
import { startWorkflows } from "@/lib/workflows/resume";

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
  // Autopilot: enforces each project's intervention policy (finished work, interrupted sessions, queued tasks,
  // playbook proposals). The scan runs often and cheaply; new work is started by the dispatch controller below.
  registerJob({
    key: "autopilot_scan",
    scheduleKind: "cron",
    cronExpression: "*/5 * * * *",
    isEnabled: () => true,
    run: async () => {
      await runAutopilotScan();
      return { status: "success" };
    }
  });
  // Reads GitHub Actions of each connected project (read-only, no Claude). Switching the scheduler off stops it too.
  registerJob({
    key: "ci_watch",
    scheduleKind: "cron",
    cronExpression: "*/10 * * * *",
    isEnabled: () => true,
    run: async () => {
      const result = await runCiWatch();
      return { status: "success", output: `projects ${result.projects}, tasks queued ${result.queued}, notes ${result.noted}, unknown ${result.unknown}` };
    }
  });
  // Disk space: alerts at 85% and removes node_modules of finished worktrees. Not awaited: deletions take minutes,
  // and the scheduler runs its jobs one after another.
  registerJob({
    key: "disk_maintenance",
    scheduleKind: "cron",
    cronExpression: "*/15 * * * *",
    isEnabled: () => true,
    run: async () => {
      void runDiskMaintenance();
      return { status: "success", output: "started in the background" };
    }
  });
  removeLeftoverFolders();
  // The delegate's trial (off unless a person switched it on for a project): open questions a restart left without a
  // proposal. The calls run in the background.
  registerJob({
    key: "delegate_trial",
    scheduleKind: "cron",
    cronExpression: "*/5 * * * *",
    isEnabled: isDelegateTrialOnAnywhere,
    run: async () => ({ status: "success", output: `projects looked at ${offerToDelegateEverywhere()}` })
  });
  // Raises and closes the notices the app can test itself (stored secrets, the agent host, logins, failed runs). No Claude.
  registerJob({
    key: "notice_checks",
    scheduleKind: "cron",
    cronExpression: "*/10 * * * *",
    isEnabled: () => true,
    run: async () => {
      const { failed } = await runNoticeChecks();
      return failed.length ? { status: "failed", error: `could not run: ${failed.join(", ")}` } : { status: "success" };
    }
  });
  // Deletions whose cleanup failed or waited for a background job are finished here and at boot.
  registerJob({
    key: "project_cleanup",
    scheduleKind: "cron",
    cronExpression: "*/10 * * * *",
    isEnabled: () => true,
    run: async () => {
      const result = await runPendingProjectCleanups();
      return { status: "success", output: `cleaned ${result.done}, pending ${result.pending}` };
    }
  });
  // One notice for each server update that did not go through, and for one that waits for a person (docs/HOST_UPDATER.md).
  registerJob({
    key: "host_update_notices",
    scheduleKind: "cron",
    cronExpression: "*/5 * * * *",
    isEnabled: () => true,
    // Quick and harmless: it also shows the updater that the new version's scheduler runs.
    duringUpdate: true,
    run: async () => ({ status: "success", output: `raised ${raiseHostUpdateNotices()}` })
  });
  // The app's own move of the default branch: at most hourly per project, only when its rule is Automatically.
  registerJob({
    key: "main_move",
    scheduleKind: "cron",
    cronExpression: "*/10 * * * *",
    isEnabled: () => true,
    run: async () => ({ status: "success", output: await runMainMoves() })
  });
  // The fixed 30-minute dispatcher job was replaced by events and per-project timers: drop its stored schedule.
  unregisterJob("autopilot_dispatch");
  // Playbook templates exist once the Recursive Factory project does; each enabled cron playbook is a scheduler job.
  const seededPlaybooks = seedPlaybookTemplates() + installOwnerTemplatesForAllProjects();
  const orphanedPlaybookRuns = failOrphanedPlaybookRuns(processBootTimeIso());
  // Workflows first: an active daily cycle replaces the daily crons of its member playbooks.
  startWorkflows();
  const playbookJobs = syncPlaybookSchedules();
  if (seededPlaybooks || orphanedPlaybookRuns) {
    logger.info("playbooks initialised", { seededPlaybooks, orphanedPlaybookRuns, ...playbookJobs });
  }
  reportInstructionsWithoutPerson();
  ensureSchedulerStarted();

  // Background Claude jobs live in-process; recover what a restart interrupted.
  const requeuedReflections = recoverPendingReflections();
  const interruptedInvestigations = failInterruptedInvestigations();
  const interruptedPlanJobs = failInterruptedPlanJobs();
  if (requeuedReflections || interruptedInvestigations || interruptedPlanJobs) {
    logger.info("background jobs recovered", { requeuedReflections, interruptedInvestigations, interruptedPlanJobs });
  }

  // Worktrees of sessions that no longer exist go (their uncommitted work is rescued to a branch first).
  const worktrees = reconcileAllWorktrees();
  if (worktrees.removed.length || worktrees.failed.length) {
    logger.info("worktrees reconciled", worktrees);
  }

  void runPendingProjectCleanups();

  // The agent host owns the conversations and keeps them running across restarts of this server: follow them again
  // (the recorder resumes from each conversation's stored cursor) and resume what a host update paused.
  startHostReconcileLoop();

  // Pick up what the restart interrupted without waiting for the first scheduled scan or a browser. The delay lets
  // the server finish booting and lets the grace period of a person who is reopening a session pass.
  const bootDelayMs = Number(process.env.RF_AUTOPILOT_BOOT_DELAY_MS || "30000");
  const bootRecovery = setTimeout(() => {
    void runAutopilotScan();
  }, bootDelayMs);
  bootRecovery.unref();
  // Queued work: dispatched when something changes, with an adaptive fallback check (docs/AUTONOMY.md).
  getDispatchController().start(bootDelayMs);
}
