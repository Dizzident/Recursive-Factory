import { PLAYBOOK_CATEGORIES, PLAYBOOK_COLLECTOR_IDS, PLAYBOOK_EFFORTS } from "@/lib/types";
import type { PlaybookCategory, PlaybookCollectorId, PlaybookEffort, PlaybookReviewTargets } from "@/lib/types";
import type { PlaybookInput } from "@/lib/playbooks/validation";

function text(data: FormData, key: string): string {
  return String(data.get(key) ?? "").trim();
}

function number(data: FormData, key: string): number {
  const raw = text(data, key);
  return raw === "" ? Number.NaN : Number(raw);
}

/**
 * Reads the playbook form. Unparseable numbers become NaN so the shared validation rejects them;
 * nothing here is trusted beyond being a string.
 */
function parseReviewTargets(data: FormData): PlaybookReviewTargets | undefined {
  const mode = text(data, "reviewMode");
  if (mode === "category") {
    return { mode, category: text(data, "reviewCategory") as PlaybookCategory };
  }
  if (mode === "ids") {
    return { mode, ids: text(data, "reviewIds").split(/[\s,]+/).filter(Boolean) };
  }
  return mode === "all" ? { mode } : undefined;
}

export function parsePlaybookForm(data: FormData): PlaybookInput {
  const kind = text(data, "triggerKind") === "cron" ? "cron" : "manual";
  const effort = text(data, "effort");
  return {
    name: text(data, "name"),
    description: text(data, "description"),
    category: text(data, "category") as PlaybookCategory,
    projectId: text(data, "projectId"),
    enabled: data.get("enabled") === "on" || data.get("enabled") === "true",
    trigger: kind === "cron" ? { kind, cron: text(data, "cron") } : { kind },
    agentId: text(data, "agentId"),
    instructions: String(data.get("instructions") ?? ""),
    promptTemplate: String(data.get("promptTemplate") ?? ""),
    collectors: data.getAll("collectors").map(String).filter((id): id is PlaybookCollectorId => (PLAYBOOK_COLLECTOR_IDS as readonly string[]).includes(id)),
    windowHours: number(data, "windowHours"),
    budget: { maxBudgetUsd: number(data, "maxBudgetUsd"), maxTurns: number(data, "maxTurns"), timeoutMinutes: number(data, "timeoutMinutes") },
    model: text(data, "model") || undefined,
    effort: (PLAYBOOK_EFFORTS as readonly string[]).includes(effort) ? (effort as PlaybookEffort) : undefined,
    requiresInput: data.get("requiresInput") === "on" || data.get("requiresInput") === "true",
    reviewTargets: parseReviewTargets(data),
    includeReferenceExample: data.get("includeReferenceExample") === "on" || data.get("includeReferenceExample") === "true"
  };
}

export const CATEGORY_LABELS: Record<PlaybookCategory, string> = {
  orchestrator: "Orchestrator",
  monitoring: "Monitoring",
  devops: "DevOps",
  improvement: "Improvement",
  feature: "Feature",
  meta: "Meta (reviews other playbooks)"
};

export { PLAYBOOK_CATEGORIES };
