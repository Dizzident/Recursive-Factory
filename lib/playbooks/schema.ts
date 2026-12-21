import type { PlaybookFinding, PlaybookReport } from "@/lib/types";

/** JSON Schema every playbook run must satisfy (`claude --json-schema`). */
export const PLAYBOOK_REPORT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    health: { type: "string", enum: ["ok", "degraded", "failing"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["info", "warning", "critical"] },
          title: { type: "string" },
          detail: { type: "string" },
          recommendation: { type: "string" },
          kind: { type: "string", enum: ["attention", "improvement", "info"] }
        },
        required: ["severity", "title", "detail", "recommendation", "kind"]
      }
    }
  },
  required: ["summary", "health", "findings"]
};

const MAX_FINDINGS = 25;
const SEVERITIES = ["info", "warning", "critical"];
const KINDS = ["attention", "improvement", "info"];
const HEALTH = ["ok", "degraded", "failing"];

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Validates the run output; returns undefined when it is not a usable report. */
export function parsePlaybookReport(raw: string): PlaybookReport | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");
    if (first === -1 || last <= first) {
      return undefined;
    }
    try {
      parsed = JSON.parse(raw.slice(first, last + 1));
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  const summary = text(obj.summary, 4000);
  if (!summary || !HEALTH.includes(String(obj.health)) || !Array.isArray(obj.findings)) {
    return undefined;
  }
  const findings: PlaybookFinding[] = [];
  for (const entry of obj.findings.slice(0, MAX_FINDINGS)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const item = entry as Record<string, unknown>;
    const title = text(item.title, 200);
    if (!title) {
      continue;
    }
    findings.push({
      severity: SEVERITIES.includes(String(item.severity)) ? (item.severity as PlaybookFinding["severity"]) : "info",
      title,
      detail: text(item.detail, 4000),
      recommendation: text(item.recommendation, 4000),
      kind: KINDS.includes(String(item.kind)) ? (item.kind as PlaybookFinding["kind"]) : "info"
    });
  }
  return { summary, health: obj.health as PlaybookReport["health"], findings };
}
