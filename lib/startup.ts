import { runClaudeAutoUpdateJob } from "@/lib/claude/auto-update-job";
import { getLogger } from "@/lib/logging/logger";
import { ensureSchedulerStarted, registerJob } from "@/lib/scheduler";

let started = false;
const logger = getLogger("startup");

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

export function ensureApplicationRuntimeStarted(): void {
  if (started || isTestRuntime()) {
    return;
  }
  started = true;
  logger.info("application runtime startup");

  registerJob({
    key: "claude_auto_update",
    scheduleKind: "daily_midnight",
    isEnabled: (settings) => settings.claudeAutoUpdateEnabled,
    run: () => runClaudeAutoUpdateJob()
  });
  ensureSchedulerStarted();
}
