/**
 * The Dashboard's "What the app is doing now" panel: one plain line per thing that is happening or waiting in a project,
 * built only from what `lib/dashboard/now-facts.ts` read from stored records. Nothing here reads the database, so every
 * state can be tested on its own. Text someone wrote (a hold's reason, a task's title) is shown as a quote, redacted and
 * cut short; no sentence is built from what it says.
 */
import { redactText, truncateAtSentence } from "@/lib/playbooks/text";
import { printableLine } from "@/lib/untrusted-text";

/**
 * After this long with nothing recorded for a merge, "is being added" would no longer be known to be true. The longest
 * step of a merge that records nothing on the way is one owner's review run, which a playbook may let run for at most
 * 60 minutes (`PLAYBOOK_LIMITS.timeoutMinutes`, lib/playbooks/validation.ts), or the checks after the review: install
 * 10, type check 5, tests 30 and lint 5 minutes at most, 50 in all (lib/integration.ts). 30 minutes are added for a slow
 * machine.
 */
export const MERGE_QUIET_LIMIT_MS = 90 * 60_000;

/** A run still marked as running this long past its own time limit has most likely been cut off. */
export const RUN_OVERDUE_GRACE_MS = 10 * 60_000;

/** How much of a stored reason or title is shown. */
export const MAX_QUOTE_CHARS = 300;
export const MAX_TITLE_CHARS = 80;
/** Owner and playbook runs named one by one; the rest are counted. */
export const MAX_RUN_LINES = 5;
/** Questions named one by one; the rest are counted. */
export const MAX_QUESTION_LINES = 3;

export type OwnerRunKind = "consult" | "review" | "plan_review" | "joint_review" | "joint_reply" | "joint_chair";

export interface NowRun {
  /** The owner's or playbook's name; absent when the playbook is gone. */
  name?: string;
  /** Absent for a playbook that is not an owner. */
  ownerKind?: OwnerRunKind;
  sessionId?: string;
  status: "queued" | "running";
  startedAt?: string;
  /** The playbook's own time limit. */
  limitMinutes?: number;
}

export interface NowMerge {
  sessionId: string;
  /** The session's first line, as stored (quoted, redacted and cut here). */
  title: string;
  /** When the merge started. */
  since: string;
  /** The latest thing recorded for this merge: its start, or an owner's review run of it starting or ending. */
  lastRecorded: string;
  /** Owners reviewing the combined result now. */
  reviewers: string[];
}

export interface NowSwitch {
  /** Empty when the stored value could not be read: it then counts as switched on. */
  since: string;
  reason: string;
}

export interface ProjectNowFacts {
  projectId: string;
  projectName: string;
  /** Reading this project's records failed: nothing else here is known. */
  readFailed?: boolean;
  /** Executing sessions whose agent is working, with a live process. */
  working: number;
  /** Executing sessions in the middle of a turn without a live process. */
  interrupted: number;
  /** Executing sessions whose agent finished its turn. */
  betweenTurns: number;
  /** Plans being written now: the autopilot's batches and plans a person asked for. */
  plansBeingWritten: number;
  /** Plans a person asked for that wait for their turn to be written. */
  plansWaitingToBeWritten: number;
  runs: NowRun[];
  merges: NowMerge[];
  /** Accepted work queued to be added, behind the merge running now or the next one. */
  mergeQueue: { count: number; firstSince?: string };
  /** Accepted work that waits for a person before it is added (held, or kept out). */
  mergeWaitsForPerson: number;
  /** What the app noted when adding accepted work needed a person (app text). */
  mergeAttention?: string;
  hold?: NowSwitch;
  pause?: NowSwitch;
  /** Queued tasks of the project, counted only for a viewer who may see the improvement pipeline. */
  tasks?: {
    /** All queued tasks. */
    queued: number;
    /** Tasks with a later date of their own, and the earliest such date. */
    ownDate: { count: number; first?: string };
    /** Tasks a person's answer declined. */
    declined: number;
    /** Tasks waiting for a person's answer. */
    blocked: number;
  };
  /** Approved plans set to start that have not started, by the app's stated reason. */
  startWaits: Array<{ reason: string; count: number }>;
  /** Open questions for this viewer about this project. */
  questions: { total: number; titles: string[] };
  investigations: number;
}

export type NowTone = "running" | "waiting" | "attention";

export interface NowLine {
  tone: NowTone;
  text: string;
  /** Someone's own words, shown apart from the app's sentence. */
  quotes?: Array<{ label: string; text: string }>;
  href?: string;
}

export interface NowGroup {
  projectId: string;
  projectName: string;
  lines: NowLine[];
}

export interface NowPanel {
  groups: NowGroup[];
  /** Set only when nothing is running, nothing waits and every read worked. */
  quiet?: string;
}

export const NOTHING_HAPPENS = "Nothing is running and nothing is waiting.";
export const NO_PROJECTS = "You are not a member of any project, so nothing is shown here.";
export const READ_FAILED = "The app could not read what is happening in this project. The rest of the page is not affected; reload to try again.";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "14:02 UTC" today, "26 Dec 2026, 14:02 UTC" on another day; undefined for a value that is not a time. */
export function formatWhen(iso: string | undefined, now: Date): string | undefined {
  if (!iso) return undefined;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return undefined;
  const time = `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")} UTC`;
  const sameDay = at.getUTCFullYear() === now.getUTCFullYear() && at.getUTCMonth() === now.getUTCMonth() && at.getUTCDate() === now.getUTCDate();
  return sameDay ? time : `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}, ${time}`;
}

/** Someone's own text as one redacted line, cut at a sentence or word end. */
export function quoteStored(text: string, maxChars = MAX_QUOTE_CHARS): string {
  const line = printableLine(text.replace(/[\r\n\u2028\u2029]+/g, " ")).replace(/\s+/g, " ").trim();
  return truncateAtSentence(redactText(line), maxChars);
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const since = (iso: string | undefined, now: Date) => {
  const when = formatWhen(iso, now);
  return when ? ` since ${when}` : "";
};
const ownerName = (run: NowRun) => (run.name ? `The ${run.name}` : "An owner whose playbook was removed");
const playbookName = (run: NowRun) => (run.name ? `The playbook "${quoteStored(run.name, MAX_TITLE_CHARS)}"` : "A playbook that was removed");

function overdue(run: NowRun, now: Date): boolean {
  if (run.status !== "running" || !run.startedAt || !run.limitMinutes) return false;
  const started = new Date(run.startedAt).getTime();
  return !Number.isNaN(started) && now.getTime() - started > run.limitMinutes * 60_000 + RUN_OVERDUE_GRACE_MS;
}

function runLine(run: NowRun, now: Date): NowLine {
  const who = run.ownerKind ? ownerName(run) : playbookName(run);
  const session = run.sessionId ? ` of ${run.sessionId}` : "";
  const what =
    run.ownerKind === "plan_review"
      ? `is reviewing the plan${session}`
      : run.ownerKind === "review"
        ? run.sessionId
          ? `is checking the finished work${session}`
          : "is reviewing a workflow step"
        : run.ownerKind === "consult"
          ? "is answering a question"
          : run.ownerKind
            ? "is taking part in a joint review"
            : "is running";
  if (overdue(run, now)) {
    return {
      tone: "attention",
      text: `${who} ${what.replace(/^is /, "was ")}: it started at ${formatWhen(run.startedAt, now)} and is still marked as running, longer than its own limit of ${run.limitMinutes} minutes. It may have been cut off.`
    };
  }
  return { tone: "running", text: `${who} ${what}${since(run.startedAt, now)}.` };
}

function mergeLines(merge: NowMerge, now: Date): NowLine[] {
  const quotes = [{ label: "Task", text: quoteStored(merge.title, MAX_TITLE_CHARS) }];
  const href = `/projects/{project}/sessions/${merge.sessionId}`;
  const what = `Adding the finished work of ${merge.sessionId} to the shared version (rf/integration)`;
  const last = new Date(merge.lastRecorded).getTime();
  if (Number.isNaN(last)) {
    return [{ tone: "attention", text: `${what} is marked as in progress, but when it started cannot be read, so the app cannot tell whether it is still going on.`, quotes, href }];
  }
  if (now.getTime() - last > MERGE_QUIET_LIMIT_MS) {
    const started = formatWhen(merge.since, now);
    const recorded = formatWhen(merge.lastRecorded, now);
    return [
      {
        tone: "attention",
        text: `${what} has taken unusually long: ${started && started !== recorded ? `it started at ${started}, and ` : ""}nothing has been recorded for it since ${recorded}, more than ${MERGE_QUIET_LIMIT_MS / 60_000} minutes ago. It may have been interrupted.`,
        quotes,
        href
      }
    ];
  }
  const now_ = merge.reviewers.length ? ` Now: ${merge.reviewers.map((name) => `the ${name}`).join(", ")} ${merge.reviewers.length === 1 ? "is" : "are"} reviewing the combined result.` : "";
  return [
    {
      tone: "running",
      text: `${what}${since(merge.since, now)}.${now_}`,
      quotes,
      href
    }
  ];
}

function switchLine(kind: "hold" | "pause", value: NowSwitch, tasks: number | undefined, now: Date): NowLine {
  const subject = kind === "hold" ? "New tasks are on hold" : "New work is paused";
  const effect =
    kind === "hold"
      ? tasks === undefined
        ? "no queued task is planned while it lasts."
        : tasks
          ? `${count(tasks, "queued task is", "queued tasks are")} not planned while it lasts.`
          : "no task is queued now, and any that is added is not planned while it lasts."
      : "no queued task is planned and no approved plan starts on its own while it lasts. Work already under way carries on.";
  if (!value.since) {
    return { tone: "waiting", text: `${subject}: the stored setting could not be read, so it counts as on, and ${effect}` };
  }
  const reason = quoteStored(value.reason);
  return { tone: "waiting", text: `${subject}${since(value.since, now)}: ${effect}`, ...(reason ? { quotes: [{ label: "Reason given", text: reason }] } : {}) };
}

/** The lines for one project, in the order the panel shows them: what runs, then what waits and why. */
export function describeProject(facts: ProjectNowFacts, now: Date): NowLine[] {
  if (facts.readFailed) return [{ tone: "attention", text: READ_FAILED }];
  const lines: NowLine[] = [];
  const link = (line: NowLine) => (line.href ? { ...line, href: line.href.replace("{project}", encodeURIComponent(facts.projectId)) } : line);

  // What runs.
  if (facts.working) lines.push({ tone: "running", text: `Work is running in ${count(facts.working, "session", "sessions")}.` });
  if (facts.plansBeingWritten) lines.push({ tone: "running", text: `${count(facts.plansBeingWritten, "plan is", "plans are")} being written.` });
  const mergeReviewers = new Set(facts.merges.flatMap((merge) => merge.reviewers.map((name) => `${merge.sessionId}:${name}`)));
  for (const merge of facts.merges) lines.push(...mergeLines(merge, now).map(link));
  // An owner reviewing a merge is named on the merge's line.
  const running = facts.runs.filter((run) => run.status === "running" && !(run.ownerKind === "review" && run.sessionId && mergeReviewers.has(`${run.sessionId}:${run.name}`)));
  for (const run of running.slice(0, MAX_RUN_LINES)) lines.push(runLine(run, now));
  if (running.length > MAX_RUN_LINES) lines.push({ tone: "running", text: `${count(running.length - MAX_RUN_LINES, "more owner or playbook run is", "more owner or playbook runs are")} running.` });
  if (facts.investigations) lines.push({ tone: "running", text: `${count(facts.investigations, "investigation is", "investigations are")} running.` });

  // What waits, and why.
  if (facts.hold) lines.push(switchLine("hold", facts.hold, facts.tasks?.queued, now));
  if (facts.pause) lines.push(switchLine("pause", facts.pause, undefined, now));
  if (facts.mergeAttention) lines.push({ tone: "attention", text: "Adding accepted work to the shared version needs a person.", quotes: [{ label: "The app's note", text: quoteStored(facts.mergeAttention) }] });
  if (facts.mergeQueue.count) {
    const more = facts.merges.length ? "more " : "";
    const queued = count(facts.mergeQueue.count, `${more}piece of accepted work waits`, `${more}pieces of accepted work wait`);
    const first = since(facts.mergeQueue.firstSince, now);
    lines.push({ tone: "waiting", text: `${queued} to be added to the shared version${first ? `, ${facts.mergeQueue.count > 1 ? "the first" : "queued"}${first}` : ""}.` });
  }
  if (facts.mergeWaitsForPerson) {
    lines.push({ tone: "waiting", text: `${count(facts.mergeWaitsForPerson, "piece of accepted work waits", "pieces of accepted work wait")} for a person before ${facts.mergeWaitsForPerson === 1 ? "it is" : "they are"} added to the shared version.` });
  }
  if (facts.interrupted) lines.push({ tone: "waiting", text: `${count(facts.interrupted, "session stopped", "sessions stopped")} in the middle of a turn and ${facts.interrupted === 1 ? "waits" : "wait"} to be resumed.` });
  if (facts.betweenTurns) lines.push({ tone: "waiting", text: `${count(facts.betweenTurns, "session has", "sessions have")} finished ${facts.betweenTurns === 1 ? "its" : "their"} turn; no agent is working in ${facts.betweenTurns === 1 ? "it" : "them"} now.` });
  if (facts.plansWaitingToBeWritten) lines.push({ tone: "waiting", text: `${count(facts.plansWaitingToBeWritten, "plan waits", "plans wait")} for ${facts.plansWaitingToBeWritten === 1 ? "its" : "their"} turn to be written.` });
  for (const wait of facts.startWaits) {
    const reason = quoteStored(wait.reason);
    lines.push({ tone: "waiting", text: `${count(wait.count, "approved plan waits", "approved plans wait")} to start.`, ...(reason ? { quotes: [{ label: "The app's reason", text: reason }] } : {}) });
  }
  const tasks = facts.tasks;
  if (tasks?.ownDate.count) {
    const first = tasks.ownDate.first && !tasks.ownDate.first.startsWith("9999") ? formatWhen(tasks.ownDate.first, now) : undefined;
    lines.push({ tone: "waiting", text: `${count(tasks.ownDate.count, "queued task waits", "queued tasks wait")} for a later date of ${tasks.ownDate.count === 1 ? "its" : "their"} own${first ? `; the earliest is ${first}` : ""}.` });
  }
  if (tasks?.declined) lines.push({ tone: "waiting", text: `${count(tasks.declined, "queued task is", "queued tasks are")} not planned: a person's answer declined ${tasks.declined === 1 ? "it" : "them"}.` });
  if (tasks?.blocked) lines.push({ tone: "waiting", text: `${count(tasks.blocked, "queued task waits", "queued tasks wait")} for a person's answer before ${tasks.blocked === 1 ? "it is" : "they are"} planned again.` });
  const queuedRuns = facts.runs.filter((run) => run.status === "queued").length;
  if (queuedRuns) lines.push({ tone: "waiting", text: `${count(queuedRuns, "owner or playbook run waits", "owner or playbook runs wait")} to start.` });
  if (facts.questions.total) {
    const named = facts.questions.titles.slice(0, MAX_QUESTION_LINES).map((title) => ({ label: "Question", text: quoteStored(title) }));
    const more = facts.questions.total - named.length;
    lines.push({
      tone: "waiting",
      text: `${count(facts.questions.total, "question waits", "questions wait")} for an answer in "Needs your decision" below${named.length && more > 0 ? `; ${more} more ${more === 1 ? "is" : "are"} not named here` : ""}.`,
      href: "#decisions",
      ...(named.length ? { quotes: named } : {})
    });
  }
  return lines;
}

/** The whole panel. `quiet` is said only when every project could be read and none has anything to show. */
export function describeNow(projects: ProjectNowFacts[], now: Date): NowPanel {
  if (!projects.length) return { groups: [], quiet: NO_PROJECTS };
  const groups = projects.map((facts) => ({ projectId: facts.projectId, projectName: facts.projectName, lines: describeProject(facts, now) })).filter((group) => group.lines.length);
  return groups.length ? { groups } : { groups, quiet: NOTHING_HAPPENS };
}

/** Queued tasks for the Running Sessions card: held ones are "on hold", only those that may start are "queued". */
export function taskCardParts(queued: number, onHold: number): string[] {
  const free = queued - onHold;
  return [onHold ? `${count(onHold, "task", "tasks")} on hold` : "", free > 0 ? `${count(free, "task", "tasks")} queued` : ""].filter(Boolean);
}
