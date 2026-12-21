import { getLogger } from "@/lib/logging/logger";
import { appendAutopilotAudit } from "@/lib/mock-db";
import type { AutopilotAuditEntry } from "@/lib/types";

const logger = getLogger("autonomy.audit");

export const AUTOPILOT_ACTOR = "autopilot";

/** Writes one line of the project's autopilot audit list and a structured log entry. Never put secrets in `summary`. */
export function recordAutopilotEvent(input: {
  projectId: string;
  ruleId: string;
  kind: AutopilotAuditEntry["kind"];
  summary: string;
  outcome: string;
  actor?: string;
  refs?: Record<string, string>;
}): AutopilotAuditEntry {
  const entry = appendAutopilotAudit({
    projectId: input.projectId,
    actor: input.actor ?? AUTOPILOT_ACTOR,
    ruleId: input.ruleId,
    kind: input.kind,
    summary: input.summary.slice(0, 500),
    outcome: input.outcome.slice(0, 500),
    refs: input.refs
  });
  logger.info("autopilot event", {
    projectId: input.projectId,
    ruleId: input.ruleId,
    kind: input.kind,
    actor: entry.actor,
    outcome: entry.outcome,
    ...(input.refs ?? {})
  });
  return entry;
}
