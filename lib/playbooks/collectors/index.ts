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
import { collectQualitySignals } from "./quality-signals";
import { collectOwnedDocuments } from "./owned-documents";
import { collectAuthzScan, collectClaudePermissions, collectContainerConfig, collectHostSafety, collectIsolationCheck, collectNpmAudit, collectSecretsScan } from "./security";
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
  feedback: collectFeedback,
  owned_documents: collectOwnedDocuments,
  npm_audit: collectNpmAudit,
  secrets_scan: collectSecretsScan,
  authz_scan: collectAuthzScan,
  container_config: collectContainerConfig,
  isolation_check: collectIsolationCheck,
  claude_permissions: collectClaudePermissions,
  host_safety: collectHostSafety,
  quality_signals: collectQualitySignals
};

export const COLLECTOR_DESCRIPTIONS: Record<PlaybookCollectorId, string> = {
  app_logs: "Warnings and errors from the application log in the window, de-duplicated with counts",
  sessions: "Session counts by status, stalled (interrupted) sessions, executing sessions without a live process with their state, success rate, branch push outcomes",
  costs: "Claude spend by day, source and playbook",
  improvement_queue: "Open improvement tasks and their age",
  playbook_runs: "Latest run of every other playbook and unacknowledged attention items",
  deployment: "Uptime, versions, agent host (version, protocol, uptime, running/paused conversations, reachability), scheduler jobs, database/disk size, what fills the code volume by category (the Recursive Factory project's own folders, for that project only), checkout commit, GitHub Actions",
  playbook_review: "For the target playbooks: current version, recent runs with objective signals, grades, reports, feedback, attention outcomes, reference examples, proposals and outcome checks",
  feedback: "New user feedback (application-level), with the session / investigation it concerns",
  owned_documents: "The owner's documents from the repository (redacted, capped), loaded before anything else",
  npm_audit: "npm audit: vulnerability counts and advisories (unknown when offline)",
  secrets_scan: "Repository and log scan for secret shapes: file, line and pattern only, never values",
  authz_scan: "Server actions and routes whose handlers show no authorization call",
  container_config: "Compose and Dockerfile: required secrets, ports, users; secrets as present / length / age only",
  isolation_check: "Per-project Unix user isolation settings and checkout ownership",
  claude_permissions: "Claude Code permission settings (allow, deny, default mode)",
  host_safety: "The host safety list and which entries the app can enforce",
  quality_signals: "Merges of the look-back window with their changed files, the latest CI result per branch, tasks the CI watch raised and commits whose tests both passed and failed (marked as untrusted data)"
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
