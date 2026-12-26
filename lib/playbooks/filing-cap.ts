/**
 * How many tasks the owners' own reviews may add to a project's queue in one day (UTC): the scheduled runs of owner
 * playbooks and the daily owners' review together. A review a person started is neither limited nor counted. A finding
 * rated high or critical, or whose rating cannot be read, is always filed and counts; only the others wait. What is left
 * out is kept in one list, which the owners' next reviews read, so they can file it if it still holds.
 */
import { listOpenImprovementTasksForProject, ownerFindingsLeftKey, ownerTasksFiledKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { capText, oneLine, redactText } from "@/lib/playbooks/text";
import type { AskBeforeStart, PlaybookFinding } from "@/lib/types";

export const DEFAULT_OWNER_TASKS_PER_DAY = 5;

/** The ratings an owner can give a finding, most serious first. */
export const FINDING_LEVELS = ["critical", "high", "warning", "info"] as const;
export type FindingLevel = (typeof FINDING_LEVELS)[number];

export const FINDING_LEVEL_DESCRIPTION =
  'How serious it is: "critical" = broken, exploitable or losing data now; "high" = a serious fault or a security weakness to fix soon; "warning" = medium; "info" = low. Critical and high findings always become tasks; the others only while the day\'s number of owner tasks lasts.';

/** A rating that is missing or unknown counts as high, so nothing serious is left out by mistake. */
export const readLevel = (value: unknown): FindingLevel => (FINDING_LEVELS.includes(value as FindingLevel) ? (value as FindingLevel) : "high");

/** A stored finding keeps "high" beside its severity, which other readers know only as info, warning or critical. */
export const findingLevel = (finding: Pick<PlaybookFinding, "severity"> & { high?: true }): FindingLevel => (finding.high && finding.severity !== "critical" ? "high" : readLevel(finding.severity));

export const mustBeFiled = (level: FindingLevel): boolean => level === "critical" || level === "high";

/** RF_OWNER_TASKS_PER_DAY: a whole number, 0 or more; anything else is the default. */
export function ownerTasksPerDay(env: NodeJS.ProcessEnv = process.env): number {
  const text = env.RF_OWNER_TASKS_PER_DAY?.trim() ?? "";
  return /^\d{1,4}$/.test(text) ? Number(text) : DEFAULT_OWNER_TASKS_PER_DAY;
}

const dayOf = (now: Date) => now.toISOString().slice(0, 10);

function filedToday(projectId: string, now: Date): number {
  try {
    const stored = JSON.parse(readMetadataValue(ownerTasksFiledKey(projectId)) || "null") as { day?: string; count?: number } | null;
    return stored?.day === dayOf(now) && Number.isSafeInteger(stored.count) ? stored.count! : 0;
  } catch {
    return 0;
  }
}

export function ownerTasksLeft(projectId: string, now: Date = new Date()): number {
  return Math.max(0, ownerTasksPerDay() - filedToday(projectId, now));
}

export function countOwnerTask(projectId: string, now: Date = new Date()): void {
  writeMetadataValue(ownerTasksFiledKey(projectId), JSON.stringify({ day: dayOf(now), count: filedToday(projectId, now) + 1 }));
}

/** The list keeps this many findings, the most serious and then the newest, each for this long after it was last raised. */
export const MAX_LEFT_OUT = 40;
export const LEFT_OUT_DAYS = 14;

export interface LeftOutFinding {
  title: string;
  detail: string;
  recommendation: string;
  level: FindingLevel;
  ownerId: string;
  owner: string;
  runId: string;
  /** When it was last left out. */
  at: string;
  /** What the task would have asked before starting, judged on the full text. A task filed later under this title keeps it. */
  askBeforeStart?: AskBeforeStart;
  /** A person's chat message reached the review that wrote it: the owners' next reviews see no text of it. */
  personInfluenced?: boolean;
}

/** As a task's title is compared when it is created, but redacted, as the list is. */
const titleKey = (title: string) => redactText(title).trim().toLowerCase();
const sameTitle = (a: string, b: string) => titleKey(a) === titleKey(b);
const mostSeriousFirst = (a: LeftOutFinding, b: LeftOutFinding) => FINDING_LEVELS.indexOf(a.level) - FINDING_LEVELS.indexOf(b.level);

function storedLeftOut(projectId: string): LeftOutFinding[] {
  try {
    const stored = JSON.parse(readMetadataValue(ownerFindingsLeftKey(projectId)) || "[]") as unknown;
    return Array.isArray(stored) ? (stored as LeftOutFinding[]).filter((entry) => typeof entry?.title === "string" && typeof entry.at === "string") : [];
  } catch {
    return [];
  }
}

const save = (projectId: string, entries: readonly LeftOutFinding[]) => writeMetadataValue(ownerFindingsLeftKey(projectId), JSON.stringify(entries));

/** What is still without a task, most serious first, then the longest waiting. */
export function leftOutFindings(projectId: string, now: Date = new Date()): LeftOutFinding[] {
  const oldest = new Date(now.getTime() - LEFT_OUT_DAYS * 24 * 60 * 60_000).toISOString();
  const open = listOpenImprovementTasksForProject(projectId);
  return storedLeftOut(projectId)
    .filter((entry) => entry.at >= oldest && !open.some((task) => sameTitle(task.description, entry.title)))
    .sort((a, b) => mostSeriousFirst(a, b) || a.at.localeCompare(b.at));
}

/** Lists a finding that got no task; false when an open task with its title exists already. Raised again, it is listed once. */
export function leaveOut(projectId: string, finding: Omit<LeftOutFinding, "at">, now: Date = new Date()): boolean {
  if (listOpenImprovementTasksForProject(projectId).some((task) => sameTitle(task.description, finding.title))) return false;
  const entry: LeftOutFinding = {
    ...finding,
    title: redactText(finding.title.trim()),
    detail: redactText(finding.detail),
    recommendation: redactText(finding.recommendation),
    askBeforeStart: finding.askBeforeStart ?? findLeftOut(projectId, finding.title)?.askBeforeStart,
    at: now.toISOString()
  };
  const others = leftOutFindings(projectId, now).filter((other) => !sameTitle(other.title, entry.title));
  save(projectId, [entry, ...others].sort((a, b) => mostSeriousFirst(a, b) || b.at.localeCompare(a.at)).slice(0, MAX_LEFT_OUT));
  return true;
}

export const findLeftOut = (projectId: string, title: string): LeftOutFinding | undefined => storedLeftOut(projectId).find((entry) => sameTitle(entry.title, title));

/** Takes a finding off the list once it has a task. */
export function settleLeftOut(projectId: string, title: string): void {
  if (findLeftOut(projectId, title)) save(projectId, storedLeftOut(projectId).filter((entry) => !sameTitle(entry.title, title)));
}

/** For the owners' next reviews: one line per finding, as data. Undefined when nothing was left out. */
export function describeLeftOut(entries: readonly LeftOutFinding[], maxChars: number): string | undefined {
  if (!entries.length) return undefined;
  const lines = entries.map((entry) => {
    const head = `- [${entry.level}] ${oneLine(entry.owner, 80)}, ${entry.at.slice(0, 10)}`;
    if (entry.personInfluenced) return `${head}: (text held back; run ${entry.runId})`;
    return `${head}: "${oneLine(entry.title, 200)}". ${oneLine(entry.detail, 500)} Proposed: ${oneLine(entry.recommendation, 300)}`;
  });
  return capText(
    ["These got no task because a limit on the owners' tasks was reached. Check each one of your own area: if it still holds, raise it again under exactly the same title; if not, leave it.", ...lines].join("\n"),
    maxChars,
    "list of findings without a task"
  );
}
