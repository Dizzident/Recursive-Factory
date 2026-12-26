// The `disk_maintenance` job: the disk alert, leftover trash, then finished worktrees' node_modules. A step that fails
// does not stop the others.
import { checkDiskUsage, noteCleanup } from "@/lib/maintenance/disk-alert";
import type { DiskUsage } from "@/lib/maintenance/disk-alert";
import { emptyTrash, sweepNodeModules } from "@/lib/maintenance/node-modules-sweep";
import type { SweepDeps } from "@/lib/maintenance/node-modules-sweep";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";

const logger = getLogger("maintenance");
const globalMaintenance = globalThis as typeof globalThis & { __rfDiskMaintenanceBusy?: boolean };

/** Returns false when a cleanup is already under way. The disk alert is checked either way. */
export async function runDiskMaintenance(deps: SweepDeps & { usage?: DiskUsage } = {}): Promise<boolean> {
  const context = logRequestStart(logger, { route: "job:disk_maintenance", method: "JOB" });
  let failed = 0;
  const step = async <T>(name: string, run: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch (error) {
      failed += 1;
      logRequestError(logger, context, error, { step: name });
      return undefined;
    }
  };
  // Before the busy check: a long cleanup must not silence the alert.
  await step("disk_alert", () => checkDiskUsage({ usage: deps.usage, now: deps.now }));
  if (globalMaintenance.__rfDiskMaintenanceBusy) {
    logRequestEnd(logger, context, failed ? 500 : 200, { failedSteps: failed, cleanup: "already running" });
    return false;
  }
  globalMaintenance.__rfDiskMaintenanceBusy = true;
  try {
    const emptied = await step("trash", () => emptyTrash(deps));
    const swept = await step("node_modules", () => sweepNodeModules(deps));
    await step("disk_notice", () => noteCleanup((emptied ?? 0) + (swept?.length ?? 0)));
  } finally {
    globalMaintenance.__rfDiskMaintenanceBusy = false;
    logRequestEnd(logger, context, failed ? 500 : 200, { failedSteps: failed });
  }
  return true;
}
