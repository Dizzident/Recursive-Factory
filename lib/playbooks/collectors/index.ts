import { getLogger, serializeError } from "@/lib/logging/logger";
import { capText, redactText } from "@/lib/playbooks/text";
import type { PlaybookCollectorId } from "@/lib/types";
import { collectAppLogs } from "./app-logs";
import { collectCosts } from "./costs";
import { collectDeployment } from "./deployment";
import { collectImprovementQueue } from "./improvement-queue";
import { collectFeedback } from "./feedback";
import { collectPlaybookReview } from "./playbook-review";
import { collectPlaybookRuns } from "./playbook-runs";
import { collectSessions } from "./sessions";
import { COLLECTOR_MAX_CHARS, COLLECTOR_MAX_CHARS_BY_ID } from "./types";
import type { CollectorContext, CollectorFn } from "./types";

const logger = getLogger("playbooks.collectors");

export const COLLECTORS: Record<PlaybookCollectorId, CollectorFn> = {
  app_logs: (context) => collectAppLogs(context),
  sessions: collectSessions,
  costs: collectCosts,
  improvement_queue: collectImprovementQueue,
  playbook_runs: collectPlaybookRuns,
  deployment: collectDeployment,
  playbook_review: collectPlaybookReview,
  feedback: collectFeedback
};

export const COLLECTOR_DESCRIPTIONS: Record<PlaybookCollectorId, string> = {
  app_logs: "Warnings and errors from the application log in the window, de-duplicated with counts",
  sessions: "Session counts by status, stalled sessions, success rate, branch push outcomes",
  costs: "Claude spend by day, source and playbook",
  improvement_queue: "Open improvement tasks and their age",
  playbook_runs: "Latest run of every other playbook and unacknowledged attention items",
  deployment: "Uptime, versions, agent host (version, protocol, uptime, running/paused conversations, reachability), scheduler jobs, database/disk size, checkout commit, GitHub Actions",
  playbook_review: "For the target playbooks: current version, recent runs with objective signals, grades, reports, feedback, attention outcomes, reference examples, proposals and outcome checks",
  feedback: "New user feedback (application-level), with the session / investigation it concerns"
};

/**
 * Runs the selected collectors. Each is isolated (a failure becomes a note), size-capped and redacted a final time,
 * so a bug in one collector can neither leak a secret nor blow up the prompt.
 */
export async function runCollectors(
  ids: readonly PlaybookCollectorId[],
  context: CollectorContext,
  overrides: Partial<Record<PlaybookCollectorId, CollectorFn>> = {}
): Promise<Record<string, string>> {
  const output: Record<string, string> = {};
  for (const id of ids) {
    const collector = overrides[id] ?? COLLECTORS[id];
    try {
      const text = await collector(context);
      output[id] = capText(redactText(text), COLLECTOR_MAX_CHARS_BY_ID[id] ?? COLLECTOR_MAX_CHARS, `${id} data`);
    } catch (error) {
      logger.warn("collector failed", { collector: id, projectId: context.project.id, playbookId: context.playbook.id, error: serializeError(error) });
      output[id] = `(the ${id} collector failed and its data is unavailable: ${redactText(error instanceof Error ? error.message : String(error)).slice(0, 200)})`;
    }
  }
  return output;
}
