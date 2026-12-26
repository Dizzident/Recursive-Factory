/**
 * How many tasks the owners' own reviews may add to a project's queue in one day (UTC): the scheduled runs of owner
 * playbooks and the daily owners' review together. A review a person started is neither limited nor counted. A finding
 * rated high or critical, or whose rating cannot be read, is not held back by it and counts; only the others wait. What is left
 * out, by it or by the limit per run, is kept in one list, which the next review its owner takes part in reads: it files the finding if it still holds.
 * It stays there until its own owner has judged it or a task was made of it, whatever its rating, its age or the length of
 * the list. Once judged, it is not shown again.
 */
import { getPlaybookRun, listOpenImprovementTasksForProject, ownerFindingsLeftKey, ownerTasksFiledKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { oneLine, redactText } from "@/lib/playbooks/text";
import type { AskBeforeStart, ImprovementTask, PlaybookFinding } from "@/lib/types";

export const DEFAULT_OWNER_TASKS_PER_DAY = 5;

/** The ratings an owner can give a finding, most serious first. */
export const FINDING_LEVELS = ["critical", "high", "warning", "info"] as const;
export type FindingLevel = (typeof FINDING_LEVELS)[number];

export const FINDING_LEVEL_DESCRIPTION =
  'How serious it is: "critical" = broken, exploitable or losing data now; "high" = a serious fault or a security weakness to fix soon; "warning" = medium; "info" = low. The day\'s number of owner tasks never holds back a critical or high finding; the others get a task only while it lasts. One run adds a limited number of tasks, and the rest is listed for the next review.';

/** In any letter case, and "medium" for a warning. A rating that is missing or unknown counts as high, so nothing serious is left out by mistake. */
export function readLevel(value: unknown): FindingLevel {
  const word = typeof value === "string" ? value.trim().toLowerCase() : "";
  return FINDING_LEVELS.find((level) => level === (word === "medium" ? "warning" : word)) ?? "high";
}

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

/**
 * A finding that was judged is kept only for the question its task would have asked (`askBeforeStart`): this long after it
 * was last raised, and while the list has no more than this many. Neither limit ends one that nobody judged.
 */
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
  /** When it was first left out without having been judged since. */
  since?: string;
  /** What the task would have asked before starting, judged on the full text. A task filed later under this title keeps it. */
  askBeforeStart?: AskBeforeStart;
  /** A person's chat message reached the review that wrote it: the owners' next reviews see no text of it. */
  personInfluenced?: boolean;
  /** A finished review of its owner was shown it: it is kept only for `askBeforeStart`. */
  judged?: true;
  /** The day (UTC) the members were told that it has no task (lib/playbooks/left-out-notice.ts). */
  noticedOn?: string;
}

/** As a task's title is compared when it is created, but redacted, as the list is. */
const titleKey = (title: string) => redactText(title).trim().toLowerCase();
const sameTitle = (a: string, b: string) => titleKey(a) === titleKey(b);
/** Tells whether an open task of the project has this title. */
function openTaskTitles(projectId: string): (title: string) => boolean {
  const titles = new Set(listOpenImprovementTasksForProject(projectId).map((task) => titleKey(task.description)));
  return (title) => titles.has(titleKey(title));
}
const sameEntry = (a: ShownLeftOut, b: ShownLeftOut) => a.at === b.at && a.ownerId === b.ownerId && sameTitle(a.title, b.title);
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

/** What is kept. An open task with its title ends one that was judged; it only hides any other, as the task may be closed undone. */
function currentLeftOut(projectId: string, now: Date): LeftOutFinding[] {
  const oldest = new Date(now.getTime() - LEFT_OUT_DAYS * 24 * 60 * 60_000).toISOString();
  const hasOpenTask = openTaskTitles(projectId);
  return storedLeftOut(projectId).filter((entry) => !entry.judged || (entry.at >= oldest && !hasOpenTask(entry.title)));
}

/** What has no task and has not been judged since, most serious first, then the longest waiting. */
export function leftOutFindings(projectId: string, now: Date = new Date()): LeftOutFinding[] {
  const hasOpenTask = openTaskTitles(projectId);
  return currentLeftOut(projectId, now)
    .filter((entry) => !entry.judged && !hasOpenTask(entry.title))
    .sort((a, b) => mostSeriousFirst(a, b) || (a.since ?? a.at).localeCompare(b.since ?? b.at));
}

/**
 * Lists a finding that got no task; false when its owner has an open task with that title. Under another owner's it is
 * listed, and hidden while that task is open. Raised again, it is listed once;
 * one that nobody judged is replaced by its own owner's words only.
 */
export function leaveOut(projectId: string, finding: Omit<LeftOutFinding, "at">, now: Date = new Date()): boolean {
  const raisedBy = (task: ImprovementTask) => task.ownerPlaybookId ?? (task.sourcePlaybookRunId ? getPlaybookRun(task.sourcePlaybookRunId)?.playbookId : undefined);
  if (listOpenImprovementTasksForProject(projectId).some((task) => sameTitle(task.description, finding.title) && raisedBy(task) === finding.ownerId)) return false;
  const earlier = findLeftOut(projectId, finding.title);
  const kept = storedLeftOut(projectId).find((other) => sameTitle(other.title, finding.title) && other.ownerId === finding.ownerId && !other.judged);
  const entry: LeftOutFinding = {
    ...finding,
    title: redactText(finding.title.trim()),
    detail: redactText(finding.detail),
    recommendation: redactText(finding.recommendation),
    askBeforeStart: finding.askBeforeStart ?? earlier?.askBeforeStart,
    at: now.toISOString(),
    since: kept ? (kept.since ?? kept.at) : now.toISOString(),
    noticedOn: kept?.noticedOn
  };
  const others = currentLeftOut(projectId, now).filter((other) => !sameTitle(other.title, entry.title) || (other.ownerId !== entry.ownerId && !other.judged));
  const sorted = [entry, ...others].sort((a, b) => Number(Boolean(a.judged)) - Number(Boolean(b.judged)) || mostSeriousFirst(a, b) || b.at.localeCompare(a.at));
  save(projectId, sorted.filter((other, index) => index < MAX_LEFT_OUT || !other.judged));
  return true;
}

/** A finding a review was shown with its text, as it was then. */
export type ShownLeftOut = Pick<LeftOutFinding, "title" | "at" | "ownerId">;

/** After a review has finished: what it was shown is not shown again, unless it left it out anew (which has a later `at`). */
export function markJudged(projectId: string, shown: readonly ShownLeftOut[]): void {
  if (!shown.length) return;
  save(projectId, storedLeftOut(projectId).map((entry) => (shown.some((seen) => sameEntry(seen, entry)) ? { ...entry, judged: true as const } : entry)));
}

/**
 * What the members were not told of yet and nobody has judged since before `waitingSince`: a serious finding, and any that
 * no review is shown the text of.
 */
export function untoldLeftOut(projectId: string, waitingSince: Date): LeftOutFinding[] {
  const hasOpenTask = openTaskTitles(projectId);
  return storedLeftOut(projectId).filter((entry) => !entry.judged && !entry.noticedOn && (mustBeFiled(readLevel(entry.level)) || entry.personInfluenced) && (entry.since ?? entry.at) < waitingSince.toISOString() && !hasOpenTask(entry.title));
}

export const noticedOn = (projectId: string, day: string): boolean => storedLeftOut(projectId).some((entry) => entry.noticedOn === day);

export function markNoticed(projectId: string, entries: readonly LeftOutFinding[], day: string): void {
  save(projectId, storedLeftOut(projectId).map((entry) => (entries.some((other) => sameEntry(other, entry)) ? { ...entry, noticedOn: day } : entry)));
}

/** By title, whoever raised it; first the one that says to ask before the start. */
export function findLeftOut(projectId: string, title: string): LeftOutFinding | undefined {
  const same = storedLeftOut(projectId).filter((entry) => sameTitle(entry.title, title));
  return same.find((entry) => entry.askBeforeStart) ?? same[0];
}

/**
 * Takes a finding off the list once the owner that raised it has made a task of it: call it only then. One of
 * another owner under the same title stays, hidden while that task is open: the task is not that owner's judgement, and
 * may be closed undone.
 */
export function settleLeftOut(projectId: string, title: string, ownerId: string): void {
  if (findLeftOut(projectId, title)) save(projectId, storedLeftOut(projectId).filter((entry) => !sameTitle(entry.title, title) || (entry.ownerId !== ownerId && !entry.judged)));
}

/**
 * For the owners' next reviews: one line per finding, as data, and which of them it shows with their text. Those that do
 * not fit are counted and stay for a later review. No text when nothing was left out.
 */
export function describeLeftOut(entries: readonly LeftOutFinding[], maxChars: number): { text?: string; shown: ShownLeftOut[] } {
  if (!entries.length) return { shown: [] };
  const intro = "These got no task because a limit on the owners' tasks, by the day or by the run, was reached. Check each one of your own area: if it still holds, raise it again under exactly the same title; if not, leave it. You are shown each of them once.";
  const lines = [intro];
  const shown: ShownLeftOut[] = [];
  let room = maxChars - intro.length - 60;
  // Those whose text is held back come last: they can stay for good, and must not keep one that can be judged from being shown.
  for (const entry of [...entries.filter((one) => !one.personInfluenced), ...entries.filter((one) => one.personInfluenced)]) {
    const head = `- [${entry.level}] ${oneLine(entry.owner, 80)}, ${entry.at.slice(0, 10)}`;
    const line = entry.personInfluenced
      ? `${head}: (text held back; run ${entry.runId})`
      : `${head}: "${oneLine(entry.title, 200)}". ${oneLine(entry.detail, 500)} Proposed: ${oneLine(entry.recommendation, 300)}`;
    if (line.length + 1 > room) break;
    room -= line.length + 1;
    lines.push(line);
    if (!entry.personInfluenced) shown.push({ title: entry.title, at: entry.at, ownerId: entry.ownerId });
  }
  const omitted = entries.length + 1 - lines.length;
  return { text: [...lines, ...(omitted ? [`…[${omitted} more for a later review]`] : [])].join("\n"), shown };
}
