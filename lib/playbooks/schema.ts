import { REPORT_LIMITS } from "@/lib/notices/same-condition";
import { DOC_CHANGE_SCHEMA, parseDocChange } from "@/lib/playbooks/doc-change";
import { FINDING_LEVEL_DESCRIPTION, FINDING_LEVELS, readLevel } from "@/lib/playbooks/filing-cap";
import { parseProposalChange } from "@/lib/playbooks/proposals";
import { GRADE_CRITERIA, PROPOSAL_CHANGE_FIELDS } from "@/lib/types";
import type { Playbook, PlaybookFinding, PlaybookReport, ReportedProposal, ReportedRunGrade, ReportedTriageItem } from "@/lib/types";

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
          kind: { type: "string", enum: ["attention", "improvement", "info"] },
          sameNotice: { type: "string", description: "Only when the prompt lists notices: the id of the one about exactly the same condition. Leave out when unsure." }
        },
        required: ["severity", "title", "detail", "recommendation", "kind"]
      }
    }
  },
  required: ["summary", "health", "findings"]
};

const SCORE = { type: "integer", minimum: 1, maximum: 5 };

const GRADES_SCHEMA = {
  type: "array",
  description: "Grades for finished runs that have no grade yet. Only runs listed as ungraded.",
  items: {
    type: "object",
    properties: {
      runId: { type: "string" },
      groundedness: SCORE,
      actionability: SCORE,
      signalToNoise: SCORE,
      completeness: SCORE,
      costEfficiency: SCORE,
      overall: SCORE,
      justification: { type: "string", description: "One line." }
    },
    required: ["runId", ...GRADE_CRITERIA, "overall", "justification"]
  }
};

const PROPOSALS_SCHEMA = {
  type: "array",
  maxItems: 3,
  description: "At most 3 proposals; one change to one playbook each; never for a playbook with a pending proposal.",
  items: {
    type: "object",
    properties: {
      playbookId: { type: "string" },
      field: { type: "string", enum: [...PROPOSAL_CHANGE_FIELDS] },
      value: {
        type: "string",
        description:
          "The FULL new value. promptTemplate/instructions: the whole text. budget: JSON {maxBudgetUsd,maxTurns,timeoutMinutes}. schedule: a 5-field UTC cron expression or 'manual'. model/effort: the name, or 'default'. collectors: JSON array of collector ids."
      },
      rationale: { type: "string", description: "Tied to specific run ids or feedback ids." },
      impact: SCORE,
      evidence: SCORE,
      risk: SCORE,
      effort: SCORE
    },
    required: ["playbookId", "field", "value", "rationale", "impact", "evidence", "risk", "effort"]
  }
};

const TRIAGE_SCHEMA = {
  type: "array",
  description: "One entry per feedback item you triaged.",
  items: {
    type: "object",
    properties: {
      feedbackId: { type: "string" },
      theme: { type: "string", description: "Short theme name shared by related items." },
      concerns: { type: "string", description: "The session, playbook or feature this concerns." }
    },
    required: ["feedbackId", "theme", "concerns"]
  }
};

/** The output schema for a playbook: the fixed report, plus grades/proposals for reviewers and triage for the feedback collector. */
export function reportSchemaFor(playbook: Pick<Playbook, "collectors"> & Partial<Pick<Playbook, "owner">>): typeof PLAYBOOK_REPORT_SCHEMA {
  const properties: Record<string, unknown> = { ...PLAYBOOK_REPORT_SCHEMA.properties };
  if (playbook.collectors.includes("playbook_review")) {
    properties.grades = GRADES_SCHEMA;
    properties.proposals = PROPOSALS_SCHEMA;
  }
  if (playbook.collectors.includes("feedback")) {
    properties.triage = TRIAGE_SCHEMA;
  }
  if (playbook.owner) {
    const findings = PLAYBOOK_REPORT_SCHEMA.properties.findings;
    const severity = { type: "string", enum: [...FINDING_LEVELS], description: FINDING_LEVEL_DESCRIPTION };
    properties.findings = { ...findings, items: { ...findings.items, properties: { ...findings.items.properties, severity } } };
    properties.proposedDocChange = DOC_CHANGE_SCHEMA;
  }
  return { ...PLAYBOOK_REPORT_SCHEMA, properties } as typeof PLAYBOOK_REPORT_SCHEMA;
}

function parseGrades(raw: unknown): ReportedRunGrade[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const grades: ReportedRunGrade[] = [];
  for (const entry of raw.slice(0, 25)) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const runId = text(item.runId, 100);
    if (!runId) continue;
    const scores = Object.fromEntries(GRADE_CRITERIA.map((criterion) => [criterion, item[criterion]])) as unknown as ReportedRunGrade["scores"];
    grades.push({ runId, scores, overall: item.overall as number, justification: text(item.justification, 600) });
  }
  return grades;
}

function parseProposals(raw: unknown): ReportedProposal[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const proposals: ReportedProposal[] = [];
  for (const entry of raw.slice(0, 10)) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const change = parseProposalChange(item.field, item.value);
    const playbookId = text(item.playbookId, 100);
    if (!change || !playbookId) continue;
    proposals.push({
      playbookId,
      change,
      rationale: text(item.rationale, 4000),
      impact: item.impact as number,
      evidence: item.evidence as number,
      risk: item.risk as number,
      effort: item.effort as number
    });
  }
  return proposals;
}

function parseTriage(raw: unknown): ReportedTriageItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: ReportedTriageItem[] = [];
  for (const entry of raw.slice(0, 100)) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const feedbackId = text(item.feedbackId, 100);
    if (feedbackId) items.push({ feedbackId, theme: text(item.theme, 120) || "Unsorted", concerns: text(item.concerns, 300) });
  }
  return items;
}

const MAX_FINDINGS = 25;
const SEVERITIES = ["info", "warning", "critical"];
const KINDS = ["attention", "improvement", "info"];
const NOTICE_ID = /^at-[0-9a-f]{12}$/;
const HEALTH = ["ok", "degraded", "failing"];

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/**
 * Owners can also rate a finding high, and a rating that cannot be read counts as high for them. The severity beside it
 * is what the finding had before owners could say "high" (a warning; an unreadable one: info), so nothing that reads
 * only the severity, such as a task's priority, treats it as more than it did then.
 */
function severityOf(value: unknown, fromOwner: boolean): Pick<PlaybookFinding, "severity" | "high"> {
  // A known severity in any letter case is that severity, for every playbook (item B12).
  const known = String(value).trim().toLowerCase();
  if (SEVERITIES.includes(known)) return { severity: known as PlaybookFinding["severity"] };
  const level = fromOwner ? readLevel(value) : "info";
  if (level !== "high") return { severity: level };
  return { severity: typeof value === "string" && value.trim().toLowerCase() === "high" ? "warning" : "info", high: true };
}

/** Validates the run output; returns undefined when it is not a usable report. */
export function parsePlaybookReport(raw: string, owner?: Pick<Playbook, "ownedPaths"> & Partial<Pick<Playbook, "owner">>): PlaybookReport | undefined {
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
    const title = text(item.title, REPORT_LIMITS.title);
    if (!title) {
      continue;
    }
    const severity = String(item.severity).trim().toLowerCase();
    findings.push({
      ...severityOf(item.severity, Boolean(owner?.owner)),
      // Any playbook that says "high" has its notice stand on its own (lib/notices/rollup.ts). For a playbook that is not an
      // owner this changes no filing and no priority: its severity stays "info", and only owners' runs are capped by level.
      title,
      detail: text(item.detail, REPORT_LIMITS.detail),
      recommendation: text(item.recommendation, REPORT_LIMITS.recommendation),
      kind: KINDS.includes(String(item.kind)) ? (item.kind as PlaybookFinding["kind"]) : "info",
      ...(severity === "high" ? { high: true as const } : {}),
      ...(NOTICE_ID.test(text(item.sameNotice, 40)) ? { sameNotice: text(item.sameNotice, 40) } : {})
    });
  }
  const report: PlaybookReport = { summary, health: obj.health as PlaybookReport["health"], findings };
  const grades = parseGrades(obj.grades);
  const proposals = parseProposals(obj.proposals);
  const triage = parseTriage(obj.triage);
  if (grades) report.grades = grades;
  if (proposals) report.proposals = proposals;
  if (triage) report.triage = triage;
  if (owner) {
    const change = parseDocChange(obj.proposedDocChange, owner).change;
    if (change) report.proposedDocChange = change;
  }
  return report;
}
