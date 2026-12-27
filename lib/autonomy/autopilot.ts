import { reconcileHost } from "@/lib/agent-host/reconcile";
import { startWaitingSessions } from "@/lib/autonomy/dispatcher";
import { scanFinishedSessions } from "@/lib/autonomy/finished-work";
import { retryRefusedPushes } from "@/lib/autonomy/publish-check";
import { routePendingProposals } from "@/lib/autonomy/proposals";
import { recoverInterruptedSessions } from "@/lib/autonomy/recovery";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { noteUnjudgedFindings } from "@/lib/playbooks/left-out-notice";
import { resumeIntegrations } from "@/lib/integration";
import { raiseDeployQuestion } from "@/lib/must-ask/deploy-request";
import { raiseMainDoorQuestions } from "@/lib/must-ask/main-door";
import { sweepFinishedWorktrees } from "@/lib/session-workspace";
import { tickWorkflows } from "@/lib/workflows/controller";

const logger = getLogger("autonomy.autopilot");

/** One autopilot executor per process: boot recovery and the periodic scan never overlap. New work is
 * started by lib/dispatch/controller.ts, which shares a per-project lock with the scan's starts. */
const globalAutopilot = globalThis as typeof globalThis & { __rfAutopilotBusy?: boolean };

async function exclusive<T>(label: string, work: () => Promise<T>): Promise<T | undefined> {
  if (globalAutopilot.__rfAutopilotBusy) {
    logger.info("autopilot busy, skipping", { label });
    return undefined;
  }
  globalAutopilot.__rfAutopilotBusy = true;
  try {
    return await work();
  } catch (error) {
    logger.error("autopilot pass failed", { label, error: serializeError(error) });
    return undefined;
  } finally {
    globalAutopilot.__rfAutopilotBusy = false;
  }
}

export interface ScanSummary {
  resumed: number;
  finishedChecked: number;
  proposalsRouted: number;
  started: number;
}

/** Frequent pass: resume interrupted sessions, look at finished work, route playbook proposals, start waiting sessions. */
export function runAutopilotScan(): Promise<ScanSummary | undefined> {
  return exclusive("scan", async () => {
    // First the app's view of the agent host (conversations it owns, ones paused for an update), so recovery never
    // resumes a conversation the host still has.
    await reconcileHost().catch((error) => logger.error("agent host reconcile failed", { error: serializeError(error) }));
    const recovered = await recoverInterruptedSessions();
    const finished = await scanFinishedSessions();
    // Completed work whose push waits for the app's check of that version, or for a yes that has come since.
    await retryRefusedPushes().catch((error) => logger.error("could not push work the app held back", { error: serializeError(error) }));
    const proposals = routePendingProposals();
    const started = await startWaitingSessions();
    resumeIntegrations();
    raiseDeployQuestion();
    // Once a day per project: what waits on rf/integration before main for the owner's yes.
    await raiseMainDoorQuestions().catch((error) => logger.error("could not ask about work that waits before main", { error: serializeError(error) }));
    // Workflow runs waiting for something whose signal was lost (or that a restart interrupted).
    await tickWorkflows();
    noteUnjudgedFindings();
    const cleaned = sweepFinishedWorktrees();
    if (cleaned.length) {
      logger.info("finished worktrees removed", { sessionIds: cleaned });
    }
    const summary = {
      resumed: recovered.filter((entry) => entry.outcome === "resumed").length,
      finishedChecked: finished.length,
      proposalsRouted: Object.keys(proposals).length,
      started: started.length
    };
    if (summary.resumed || summary.finishedChecked || summary.proposalsRouted || summary.started) {
      logger.info("autopilot scan", summary);
    }
    return summary;
  });
}
