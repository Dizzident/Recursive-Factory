/**
 * The one model call of the Team Manager: a tool-less, read-only one-shot that words causes and suggests backlog
 * changes. Everything it reads (task text, reflections, review findings, audit entries, workflow notes, the agent's
 * last message, log lines) is untrusted: redacted, capped and marked as data. Its answer is only ever read through
 * `parseAdvice`, which drops whatever does not name a record the app put in the prompt; it cannot name an operation
 * the app would run by itself.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

import { getLogDirectory, getLogger, serializeError } from "@/lib/logging/logger";
import {
  getImprovementTask,
  getSessionById,
  listAutopilotAudit,
  listOpenImprovementTasksForProject,
  listPlaybookRuns,
  listPlaybooks,
  listSessionsForProject
} from "@/lib/mock-db";
import { logFilesForWindow } from "@/lib/playbooks/collectors/app-logs";
import { collectImprovementQueue } from "@/lib/playbooks/collectors/improvement-queue";
import { capText, oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";
import { isHeldBackRun } from "@/lib/team-manager/detect";
import { isHeldBackSession, isHeldBackTask } from "@/lib/team-manager/held-back";
import { listRuns } from "@/lib/workflows/store";
import { listThread } from "@/lib/workflows/thread";
import type { Finding } from "@/lib/team-manager/detect";
import type { Playbook, Project } from "@/lib/types";

const logger = getLogger("team-manager");

export const MAX_INVESTIGATED = 10;
const MAX_EVIDENCE_CHARS = 1500;
const MAX_LOG_LINES_PER_FINDING = 6;
const MAX_LOG_LINES_SCANNED = 200_000;
const LOG_WINDOW_MS = 24 * 60 * 60_000;
const MAX_PROMPT_SECTION = 6000;
const MAX_NOTICES = 30;

export const SUGGESTABLE = ["resume", "retry_plan", "nudge", "requeue"] as const;

/** What the run report says for each suggestion. */
export const SUGGESTION_SENTENCES: Readonly<Record<(typeof SUGGESTABLE)[number], string>> = {
  resume: "The model suggests resuming the session.",
  retry_plan: "The model suggests proposing the plan again.",
  nudge: "The model suggests sending the agent a message.",
  requeue: "The model suggests putting the task back in the queue."
};

export interface Advice {
  causes: Array<{ findingId: string; cause: string }>;
  /** Shown beside the finding; the app chooses what it does from its own records alone. */
  suggestions: Array<{ findingId: string; operation: (typeof SUGGESTABLE)[number] }>;
  duplicates: Array<{ taskIds: string[]; reason: string }>;
  priorities: Array<{ taskId: string; priority: number; reason: string }>;
  policy: Array<{ findingId: string; area: "security" | "architecture"; title: string; detail: string }>;
  fixes: Array<{ findingId: string; title: string; detail: string; recommendation: string }>;
  /** Open notices sorted: which one looks the same, and a next step. Shown as a suggestion; no notice is changed. */
  notices?: Array<{ noticeId: string; sameAs?: string; nextStep?: string }>;
}

const str = { type: "string" };
const items = (properties: Record<string, unknown>) => ({ type: "array", items: { type: "object", properties, required: Object.keys(properties) } });

export const ADVICE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    causes: items({ findingId: str, cause: str }),
    suggestions: items({ findingId: str, operation: { type: "string", enum: [...SUGGESTABLE] } }),
    duplicates: items({ taskIds: { type: "array", items: str }, reason: str }),
    priorities: items({ taskId: str, priority: { type: "integer", minimum: 0, maximum: 80 }, reason: str }),
    policy: items({ findingId: str, area: { type: "string", enum: ["security", "architecture"] }, title: str, detail: str }),
    fixes: items({ findingId: str, title: str, detail: str, recommendation: str }),
    notices: { type: "array", items: { type: "object", properties: { noticeId: str, sameAs: str, nextStep: str }, required: ["noticeId"] } }
  },
  required: ["causes", "suggestions", "duplicates", "priorities", "policy", "fixes"]
};

/** The latest completed Playbook Reviewer run of the project, whose findings feed the backlog. */
export function latestReviewerRun(projectId: string) {
  const reviewer = listPlaybooks({ projectIds: [projectId] }).find((playbook) => playbook.templateKey === "playbook-reviewer");
  return reviewer ? listPlaybookRuns(reviewer.id).find((run) => run.status === "completed" && run.report && !run.owner) : undefined;
}

/**
 * Over stable things only: finding kinds, record ids and state or attempt counts, and the reviewer run already read.
 * Never an age or the time now, so the clock alone makes no new call.
 */
export function fingerprintOf(findings: readonly Finding[], reviewerRunId?: string): string {
  const parts = findings.map((finding) => `${finding.kind}|${finding.targetId}|${finding.state}`).sort();
  return createHash("sha256").update(JSON.stringify([parts, reviewerRunId ?? null])).digest("hex");
}

/** Warn and error entries of the last day that name the target: level, scope and message only. */
async function logLines(ids: readonly string[], now: Date, logDir: string): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>(ids.map((id) => [id, []]));
  let scanned = 0;
  try {
    for (const file of logFilesForWindow(logDir, new Date(now.getTime() - LOG_WINDOW_MS), now)) {
      const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of lines) {
        if ((scanned += 1) > MAX_LOG_LINES_SCANNED) {
          lines.close();
          return found;
        }
        if (!line.includes('"level":"warn"') && !line.includes('"level":"error"')) continue;
        const id = ids.find((candidate) => line.includes(`"${candidate}"`));
        if (!id) continue;
        try {
          const entry = JSON.parse(line) as Record<string, unknown>;
          const bucket = found.get(id)!;
          bucket.push(`${String(entry.level)} ${oneLine(String(entry.scope ?? "app"), 60)}: ${oneLine(redactText(String(entry.message ?? "")), 160)}`);
          if (bucket.length > MAX_LOG_LINES_PER_FINDING) bucket.shift();
        } catch {
          // Not a log entry.
        }
      }
    }
  } catch (error) {
    logger.warn("could not read the app log", { error: serializeError(error) });
  }
  return found;
}

export async function gatherEvidence(projectId: string, findings: readonly Finding[], now: Date, logDir: string = getLogDirectory()): Promise<string> {
  const chosen = findings.slice(0, MAX_INVESTIGATED);
  const logs = await logLines(chosen.map((finding) => finding.targetId), now, logDir);
  const audit = listAutopilotAudit(projectId, 500);
  const runs = listRuns(projectId);
  return chosen
    .map((finding) => {
      const id = finding.targetId;
      // A decision may be members-only, and held-back work stays held back: the app's own words only.
      const heldBack =
        finding.targetType === "decision" ||
        (finding.targetType === "session" && isHeldBackSession(id)) ||
        (finding.targetType === "task" && isHeldBackTask(getImprovementTask(id))) ||
        runs.some((candidate) => candidate.id === id && isHeldBackRun(candidate));
      if (heldBack) return `### ${finding.id}\n${finding.title}\n${finding.cause}`;
      const entries = audit
        .filter((entry) => Object.values(entry.refs ?? {}).some((value) => value.split(",").includes(id)) || entry.summary.includes(id))
        // An entry that also names held-back work may quote it.
        .filter((entry) => !Object.values(entry.refs ?? {}).some((value) => value.split(",").some((ref) => isHeldBackSession(ref) || isHeldBackTask(getImprovementTask(ref)))))
        .slice(0, 5)
        .map((entry) => `audit: ${oneLine(redactText(`${entry.summary}: ${entry.outcome}`), 200)}`);
      const run = runs.find((candidate) => (candidate.id === id || candidate.subject.sessionId === id) && candidate.templateKey !== "owners-review" && !isHeldBackRun(candidate));
      const thread = run
        ? listThread(run.id)
            .slice(-4)
            .map((message) => `workflow note: ${oneLine(redactText(`${message.role}: ${message.summary}`), 200)}`)
        : [];
      const reply = finding.targetType === "session" ? getSessionById(id)?.agentTurn?.replyText : undefined;
      const lines = [...entries, ...thread, ...(reply ? [`agent's last message: ${oneLine(redactText(reply).slice(-500), 500)}`] : []), ...(logs.get(id) ?? []).map((line) => `log: ${line}`)];
      return capText(`### ${finding.id}\n${finding.title}\n${finding.cause}\n${lines.join("\n")}`, MAX_EVIDENCE_CHARS, "evidence");
    })
    .join("\n\n");
}

export interface PromptParts {
  findings: string;
  improvement_queue: string;
  reviewer_findings: string;
  reflections: string;
}

export async function buildPromptParts(input: { project: Project; playbook: Playbook; findings: readonly Finding[]; now: Date; logDir?: string }): Promise<PromptParts> {
  const { project, playbook, findings, now } = input;
  const reviewer = latestReviewerRun(project.id)?.report?.findings ?? [];
  const reflections = listSessionsForProject(project.id)
    .filter((session) => session.reflectionData && !isHeldBackSession(session.id) && now.getTime() - Date.parse(session.updatedAt) < 7 * 24 * 60 * 60_000)
    .slice(0, 6)
    .map((session) => `- ${session.id}: ${truncateAtSentence(oneLine(redactText(session.reflectionData!), 900), 900)}`);
  const clip = (text: string) => capText(redactText(text), MAX_PROMPT_SECTION, "section");
  return {
    findings: clip((await gatherEvidence(project.id, findings, now, input.logDir)) || "(nothing is stuck)"),
    improvement_queue: clip(collectImprovementQueue({ project, playbook, now }, isHeldBackTask)),
    reviewer_findings: clip(reviewer.slice(0, 10).map((finding) => `- ${oneLine(finding.title, 150)}: ${oneLine(finding.recommendation, 250)}`).join("\n") || "(none)"),
    reflections: clip(reflections.join("\n") || "(none)")
  };
}

const text = (value: unknown, max: number) => (typeof value === "string" ? oneLine(redactText(value), max) : "");
const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter((entry) => entry && typeof entry === "object").slice(0, 20) : []);

/** Only open notices the prompt listed, each once. A notice others point at points nowhere itself, so there are no chains. */
function sortedNotices(value: unknown, noticeIds: readonly string[]): NonNullable<Advice["notices"]> {
  const known = new Set(noticeIds);
  const entries = new Map<string, { noticeId: string; sameAs?: string; nextStep?: string }>();
  const targets = new Set<string>();
  for (const entry of Array.isArray(value) ? value.filter((item) => item && typeof item === "object").slice(0, MAX_NOTICES) : []) {
    const { noticeId, sameAs, nextStep } = entry as Record<string, unknown>;
    if (typeof noticeId !== "string" || !known.has(noticeId) || entries.has(noticeId)) continue;
    const linked = typeof sameAs === "string" && sameAs !== noticeId && known.has(sameAs) && !targets.has(noticeId) && !entries.get(sameAs)?.sameAs ? sameAs : undefined;
    const step = text(nextStep, 200);
    if (!linked && !step) continue;
    if (linked) targets.add(linked);
    entries.set(noticeId, { noticeId, ...(linked ? { sameAs: linked } : {}), ...(step ? { nextStep: step } : {}) });
  }
  return [...entries.values()];
}

/** Keeps only what names a finding or an open task the app itself put in the prompt. */
export function parseAdvice(raw: string, projectId: string, findings: readonly Finding[], noticeIds: readonly string[] = []): Advice | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.causes)) return undefined;
  const known = new Set(findings.slice(0, MAX_INVESTIGATED).map((finding) => finding.id));
  const open = new Set(listOpenImprovementTasksForProject(projectId).map((task) => task.id));
  const forFinding = (value: unknown) => list(value).filter((entry) => known.has(String(entry.findingId)));
  const notices = sortedNotices(parsed.notices, noticeIds);
  return {
    ...(notices.length ? { notices } : {}),
    causes: forFinding(parsed.causes).flatMap((entry) => {
      const cause = text(entry.cause, 300);
      return cause ? [{ findingId: String(entry.findingId), cause }] : [];
    }),
    suggestions: forFinding(parsed.suggestions).flatMap((entry) =>
      (SUGGESTABLE as readonly unknown[]).includes(entry.operation) ? [{ findingId: String(entry.findingId), operation: entry.operation as Advice["suggestions"][number]["operation"] }] : []
    ),
    duplicates: list(parsed.duplicates).flatMap((entry) => {
      const taskIds = Array.isArray(entry.taskIds) ? [...new Set(entry.taskIds.map(String))].filter((id) => open.has(id)).slice(0, 5) : [];
      return taskIds.length > 1 ? [{ taskIds, reason: text(entry.reason, 200) }] : [];
    }),
    priorities: list(parsed.priorities).flatMap((entry) =>
      open.has(String(entry.taskId)) && Number.isInteger(entry.priority) ? [{ taskId: String(entry.taskId), priority: entry.priority as number, reason: text(entry.reason, 200) }] : []
    ),
    policy: forFinding(parsed.policy).flatMap((entry) => {
      const title = text(entry.title, 150);
      const area = entry.area === "security" ? "security" : entry.area === "architecture" ? "architecture" : undefined;
      return title && area ? [{ findingId: String(entry.findingId), area, title, detail: text(entry.detail, 2000) }] : [];
    }),
    fixes: forFinding(parsed.fixes).flatMap((entry) => {
      const title = text(entry.title, 150);
      return title ? [{ findingId: String(entry.findingId), title, detail: text(entry.detail, 2000), recommendation: text(entry.recommendation, 1000) }] : [];
    })
  };
}
