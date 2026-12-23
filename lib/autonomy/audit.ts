import { getLogger } from "@/lib/logging/logger";
import { appendAutopilotAudit } from "@/lib/mock-db";
import { redactText, truncateAtSentence } from "@/lib/playbooks/text";
import type { AutopilotAuditEntry } from "@/lib/types";

const logger = getLogger("autonomy.audit");

export const AUTOPILOT_ACTOR = "autopilot";
const MAX_CHARS = 500;

/**
 * A marked cut, redacted first so it cannot leave part of a secret. Text that fits is stored as given: the redactor would
 * rewrite the app's own sentences ("secrets or tokens: …").
 */
const fit = (text: string) => (text.length <= MAX_CHARS ? text : truncateAtSentence(redactText(text), MAX_CHARS));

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
    summary: fit(input.summary),
    outcome: fit(input.outcome),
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
