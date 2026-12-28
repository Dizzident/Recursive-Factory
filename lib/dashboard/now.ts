/**
 * The Dashboard's "What the app is doing now" panel: one plain line per thing that is happening or waiting in a project,
 * built only from what `lib/dashboard/now-facts.ts` read. Nothing here reads the database, so every state can be tested
 * on its own. Text someone wrote (a hold's reason, a task's title, an owner's name) is quoted, redacted and cut short;
 * no sentence is built from what it says.
 */
import type { CheckName, RunningCheck } from "@/lib/check-activity";
import { redactText, truncateAtSentence } from "@/lib/playbooks/text";
import { printableLine } from "@/lib/untrusted-text";

/**
 * After this long with nothing recorded for a merge, "is being added" would no longer be known to be true. The longest
 * step of a merge that records nothing on the way is one owner's review run, which a playbook may let run for at most
 * 60 minutes (`PLAYBOOK_LIMITS.timeoutMinutes`, lib/playbooks/validation.ts), or the checks after the review: install
 * 10, type check 5, tests 30 and lint 5 minutes at most, 50 in all (lib/integration.ts). 30 minutes are added for a slow
 * machine. A check of the merge that is running now (lib/check-activity.ts) counts as a sign of progress too.
 */
export const MERGE_QUIET_LIMIT_MS = 90 * 60_000;

/**
 * After this long, "is being started" would no longer be known to be true. A start creates the session's worktree and
 * installs its dependencies, which may take 10 minutes (`INSTALL_TIMEOUT_MS`, lib/git-worktrees.ts), and asks the agent
 * host to start the agent, 30 seconds a request (lib/agent-host/client.ts). Fetching and `git worktree add` have no time
 * limit of their own; 10 minutes are added for them and for a slow machine.
 */
export const START_QUIET_LIMIT_MS = 20 * 60_000;

/** A run still marked as running this long past its own time limit has most likely been cut off. */
export const RUN_OVERDUE_GRACE_MS = 10 * 60_000;

/** How much of a stored reason or title is shown. */
export const MAX_QUOTE_CHARS = 300;
export const MAX_TITLE_CHARS = 80;
/** Reviews, checks and plans named one by one; the rest are counted. */
export const MAX_RUN_LINES = 5;
/** Sessions named one by one in a line; the rest are counted. */
export const MAX_NAMED_SESSIONS = 5;
/** Questions and recorded reasons named one by one; the rest are counted. */
export const MAX_QUESTION_LINES = 3;

export type OwnerRunKind = "consult" | "review" | "plan_review" | "joint_review" | "joint_reply" | "joint_chair";

export interface NowRun {
  /** The owner's or playbook's name, as stored; absent when the playbook is gone. */
  name?: string;
  /** Absent for a playbook that is not an owner (a regular check). */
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
  /** Owners reviewing the combined result now, by name as stored. */
  reviewers: string[];
  /** Checks of this merge running now (in memory, lib/check-activity.ts). */
  checks: RunningCheck[];
}

export interface NowPlan {
  /** The tasks' or session's first line, as stored. */
  title: string;
  /** Absent while the batch has no session yet. */
  sessionId?: string;
}

export interface NowSwitch {
  /** Empty when the stored value could not be read: it then counts as switched on. */
  since: string;
  reason: string;
}

export interface NowTasks {
  /** The viewer may see the improvement pipeline: counts and titles are shown; otherwise only that tasks exist. */
  visible: boolean;
  /** Not on hold for any reason, not being planned: the app may plan them. */
  free: number;
  /** Held by the project's hold or pause. */
  switchHeld: number;
  /** Marked as taken up by a plan being written or by a session (the mark may be stale after a restart). */
  taken: number;
  /** With a later start date of their own (of the switch-held ones too), and the earliest. */
  ownDate: { count: number; first?: string };
  /** Turned down by a person's answer (of the switch-held ones too). */
  declined: number;
  /** Waiting for a person's answer (of the switch-held ones too). */
  blocked: number;
  /** Probably done already: a person is asked (lib/autonomy/queue-triage.ts). */
  looksDone: number;
  /** Proposed changes to playbooks: not started as sessions. */
  checkChanges: number;
  /** Marked as in progress (`testing`) with no session recorded, or one whose record cannot be found. */
  lost: number;
  /**
   * Open tasks that give an agent the undo of a refused change (lib/must-ask/main-door.ts): when each was made, and whether
   * the no it carries out was a person's (`refusedByPerson`). None for a refusal that is done (`undoneBy`).
   */
  undoTasks?: Array<{ since: string; byPerson: boolean }>;
  /** What the dispatcher's last pass recorded as holding back waiting work (`getWaitingBatches`). */
  recorded: Array<{ title: string; reason: string }>;
}

export interface NowStart {
  sessionId: string;
  /** When the start began (its slot was taken), or the last change of a session marked as running without a turn yet. */
  since?: string;
}

/**
 * Claude's usage limit, which holds for every project: until when, or stored but not readable. An unreadable one holds
 * back no new work (`usageLimitedUntil` reports none, lib/autonomy/dispatcher.ts), only a timed-out plan's second try
 * (`mayRetryPlan`) and the delegate's trial runs (lib/delegate/shadow.ts).
 */
export type NowUsageLimit = { until: string } | { unreadable: true };

/** The app's last recorded try at putting finished work on the main branch (`readMainMoveRecord`, lib/auto-update/main-move.ts). */
export interface NowMainMove {
  phase: "pushing" | "waiting" | "refused";
  at?: string;
  /** The app's own reason, as stored. */
  reason?: string;
  /** Waiting for a reason recorded before anything was looked at: no GitHub connection, or GitHub could not be read. */
  notChecked?: true;
  /** Stopped because refused work holds main back and nothing takes it out any more (`NOTHING_TAKES_IT_OUT_REASON`). */
  nothingTakesItOut?: true;
  /** The open notice the stop left on the Dashboard (key `main-move/refused`). */
  noticeId?: string;
}

/**
 * Where the undo of a no stands, as the door stored it (`UndoStage`, `undoRequestsForDashboard`, lib/must-ask/main-door.ts):
 * its question is open (`asked`); a person answered it (`answered`); its answer could not be used (not a person's, or
 * its time unreadable), which counts for nothing (`reask`); a person answered "Not now" (`later`); its checks wait until `at`, or the next run where
 * that time cannot be read (`checks`); the app works on it.
 */
export type NowUndoStage = { kind: "asked"; decisionId: string } | { kind: "answered" } | { kind: "reask" } | { kind: "later" } | { kind: "checks"; at?: string } | { kind: "app" };

/**
 * Refused work the app is taking out of the shared version again (decision 0066), from the undo requests waiting
 * (`undoRequestsForDashboard`, lib/must-ask/main-door.ts): those filed for a no to a session's work, with when the undo
 * was filed, else when the no was given, and whether that no was a person's (`readRefused`, `refusedByPerson`); how many
 * the app asked for itself (`only`); and how many name neither. A refusal whose undo stands (`undoneBy`) is done and is
 * not among them.
 */
export interface NowTakingOut {
  /**
   * The noes being carried out, by session; while one is, no other finished work is added to the shared version
   * (`refusedUndoWaits`, lib/must-ask/main-door.ts). `stage`: of a session with several, the one that needs a person first.
   */
  undos: Array<{ sessionId: string; since?: string; byPerson: boolean; stage?: NowUndoStage }>;
  /** Asked for by the app itself: exactly a merge it made that must not go live. */
  appOwn: number;
  /** Naming no session and not the app's own: whose no it carries out is not known. */
  other: number;
}

/**
 * Finished work held for a person in the day's question (`mustAskHeld`), sorted by the conditions the question itself uses
 * (`heldMergesForDashboard`, lib/must-ask/main-door.ts).
 */
export interface NowHeldForDay {
  /** Asked; a yes lets it in. */
  yes: string[];
  /** An owner could not look at it yet and tries again before a person is asked (`waiting`). */
  ownersWaiting?: string[];
  /** The app could not check everything about it and tries again by itself; not asked yet. */
  retrying?: string[];
  /** The app could not check everything about it after trying again: asked, but no answer lets it in. */
  unchecked: string[];
  /** It contains work a person said no to (`refusedByPerson`): no answer lets it in. */
  refused: string[];
  /** It contains work that was kept out before, by a no that was not a person's or is not known: no answer lets it in. */
  keptBefore?: string[];
  /** A person's answer about it in the day's question is still to be carried out (`unfinishedAnswersForDashboard`). */
  answered?: string[];
  /** The earliest time one of the asked ones was first held (`heldSince.first`). */
  firstSince?: string;
}

/**
 * Completed work that is not on GitHub because its push waits (lib/autonomy/publish-check.ts), by session.
 */
export interface NowPublishing {
  /** The app has not checked the version it would publish yet; its next pass does, then pushes or asks. */
  unchecked: string[];
  /** The app's passes could not tell which version to check, three times or more in a row; a notice told the members. */
  cannotCheck: string[];
  /**
   * It holds something only a person decides before it is published, asked in a question of its own: `decisionId`, that
   * question while it is open; without one, no question about it is open and only "Push branch" asks again.
   */
  needsYes: Array<{ sessionId: string; decisionId?: string }>;
}

/** The server's updates of the app (lib/host-updater): a request to start nothing new, and its last report. */
export interface NowServerUpdate {
  /** The updater asked the app to start nothing new (`readQuiesceRequest`); holds for every project. */
  quiesced?: boolean;
  /**
   * Only on the factory's own project: an update running, automatic updates switched off on the server, one that only a
   * person can let happen, or no recent report.
   */
  updater?: { state: "updating" | "switched_off" | "needs_person" | "stale"; at: string };
}

export interface ProjectNowFacts {
  projectId: string;
  projectName: string;
  /** Reading this project's records failed: nothing else here is known. */
  readFailed?: boolean;
  /** Executing sessions whose agent is working, with a live process. */
  working: number;
  /** Executing sessions in the middle of a turn without a live process, by id. */
  interrupted: string[];
  /** Executing sessions whose agent's last turn has ended, by id. */
  betweenTurns: string[];
  /** Sessions whose agent is being started (a held slot, or running with no turn and no process yet). */
  starting?: NowStart[];
  /** Finished sessions the app looks back at, by whether the job runs, waits in this process, or neither (left from before a restart). */
  reflections?: { running: string[]; queued: string[]; stale: string[] };
  /** Plans the autopilot saved that are neither started, set to start nor asked about, and not shown as being written or reviewed. */
  unfinishedPlans?: string[];
  /** Finished sessions whose work was sent back to their agent while the session is not running. */
  sentBackIdle?: string[];
  /** The viewer may start an approved plan of this project (`hasProjectAccess`). */
  mayApprovePlans?: boolean;
  usageLimit?: NowUsageLimit;
  /** Plans being written or revised now. */
  plansBeingWritten: NowPlan[];
  /** Plans a person asked for that wait for their turn to be written. */
  plansWaitingToBeWritten: number;
  /** Approved plans that are not set to start and not asked about: someone starts them in Sessions. */
  plansToApprove: number;
  /** Sessions in planning whose plan nobody has approved, with none being written. */
  unapprovedPlans: number;
  runs: NowRun[];
  /** Checks after an agent's turn running now (in memory). */
  checks: RunningCheck[];
  merges: NowMerge[];
  /** Accepted work queued to be added, behind the merge running now or the next one. */
  mergeQueue: { count: number; firstSince?: string };
  /** Accepted work that waits for a person before it is added. */
  mergeWaitsForPerson: number;
  /** Finished work kept out of the shared version until a person accepts it again. */
  keptOut: number;
  /**
   * Of those, the ones a person sent back while they held refused work whose new task, to do them again without that part,
   * is still open (`redoWithout`, lib/must-ask/main-door.ts: their task is closed as replaced by one with a
   * `redo-without:` key).
   */
  keptOutRedone?: number;
  heldForDay?: NowHeldForDay;
  publishing?: NowPublishing;
  /** Finished work held because it contains another session's work that still waits (`waitsFor`), by that session. */
  waitsBehind?: Array<{ sessionId: string; waiting: string[] }>;
  takingOut?: NowTakingOut;
  mainMove?: NowMainMove;
  serverUpdate?: NowServerUpdate;
  /** What the app noted when something about the shared version needed a person (app text). */
  mergeAttention?: string;
  hold?: NowSwitch;
  pause?: NowSwitch;
  tasks?: NowTasks;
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
export const REASON_LABEL = "Reason recorded";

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

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "less than a minute", "34 minutes", "2 hours 5 minutes", "3 days"; undefined for a time that is not in the past. */
export function formatDuration(iso: string | undefined, now: Date): string | undefined {
  const at = iso ? new Date(iso).getTime() : Number.NaN;
  if (Number.isNaN(at)) return undefined;
  const minutes = Math.floor((now.getTime() - at) / 60_000);
  if (minutes < 0) return undefined;
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return count(minutes, "minute", "minutes");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${count(hours, "hour", "hours")}${minutes % 60 ? ` ${count(minutes % 60, "minute", "minutes")}` : ""}`;
  return count(Math.floor(hours / 24), "day", "days");
}

/** " since 15:13 UTC (34 minutes)", or nothing for a time that cannot be read. */
function since(iso: string | undefined, now: Date): string {
  const when = formatWhen(iso, now);
  if (!when) return "";
  const long = formatDuration(iso, now);
  return ` since ${when}${long ? ` (${long})` : ""}`;
}

const CUT_NOTE = / …\[truncated: \d+ more characters omitted\]$/;

/** Someone's own text as one redacted line, cut at a sentence or word end and marked with " …" where it was cut. */
export function quoteStored(text: string, maxChars = MAX_QUOTE_CHARS): string {
  const line = printableLine(text.replace(/[\r\n\u2028\u2029]+/g, " ")).replace(/\s+/g, " ").trim();
  return truncateAtSentence(redactText(line), maxChars).replace(CUT_NOTE, " …");
}

/** Someone's text inside the app's sentence: cut short, and its own double quotes made single, so it cannot close a quote. */
const plain = (text: string) => quoteStored(text, MAX_TITLE_CHARS).replace(/["\u201c\u201d]/g, "'");
const inline = (text: string) => `"${plain(text)}"`;

/** "s-1", "s-1 and s-2", "s-1, s-2 and s-3", and "…, s-5 and 2 more" past the limit. */
function names(items: string[], limit = MAX_NAMED_SESSIONS): string {
  const shown = items.slice(0, limit);
  const rest = items.length - shown.length;
  const parts = rest > 0 ? [...shown, `${rest} more`] : shown;
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "");
}
const reviewerName = (name: string | undefined) => (name ? `The ${plain(name)}` : "A reviewer that no longer exists");
const checkName = (run: NowRun) => (run.name ? `The regular check ${inline(run.name)}` : "A regular check that no longer exists");
const CHECK_LABEL: Record<CheckName, string> = { typecheck: "type check", tests: "tests", lint: "lint check" };

function overdue(run: NowRun, now: Date): boolean {
  if (run.status !== "running" || !run.startedAt || !run.limitMinutes) return false;
  const started = new Date(run.startedAt).getTime();
  return !Number.isNaN(started) && now.getTime() - started > run.limitMinutes * 60_000 + RUN_OVERDUE_GRACE_MS;
}

function runLine(run: NowRun, now: Date): NowLine {
  const who = run.ownerKind ? reviewerName(run.name) : checkName(run);
  const session = run.sessionId ? ` of ${run.sessionId}` : "";
  const what =
    run.ownerKind === "plan_review"
      ? `is reviewing the plan${session}`
      : run.ownerKind === "review"
        ? run.sessionId
          ? `is checking the finished work${session}`
          : "is reviewing one step of a larger job"
        : run.ownerKind === "consult"
          ? "is answering a question"
          : run.ownerKind
            ? "is discussing the plans with the other reviewers"
            : "is running";
  if (overdue(run, now)) {
    return {
      tone: "attention",
      text: `${who} ${what.replace(/^is /, "was ")}: it started at ${formatWhen(run.startedAt, now)} and should have finished within ${run.limitMinutes} minutes, but it is still marked as running. It may have stopped.`
    };
  }
  return { tone: "running", text: `${who} ${what}${since(run.startedAt, now)}.` };
}

/** The latest sign of progress of a merge: what was recorded for it, or a check of it running now. */
function lastSign(merge: NowMerge): number {
  const times = [merge.lastRecorded, ...merge.checks.map((check) => check.since)].map((iso) => new Date(iso).getTime()).filter((time) => !Number.isNaN(time));
  return times.length ? Math.max(...times) : Number.NaN;
}

/** A merge is "being added" only while there has been a sign of progress within the limit. Read by the panel and the card. */
export function mergeState(merge: NowMerge, now: Date): "going" | "quiet" | "unknown" {
  const last = lastSign(merge);
  if (Number.isNaN(last)) return "unknown";
  return now.getTime() - last > MERGE_QUIET_LIMIT_MS ? "quiet" : "going";
}

function mergeLine(merge: NowMerge, now: Date): NowLine {
  const href = `/projects/{project}/sessions/${merge.sessionId}`;
  // The title is quoted as stored, and no word of it is read.
  const work = `${inline(merge.title)} (${merge.sessionId})`;
  const state = mergeState(merge, now);
  if (state === "unknown") {
    return { tone: "attention", text: `Finished work is marked as being added to the shared version: ${work}. When it started cannot be read, so the app cannot tell whether it is still going on.`, href };
  }
  if (state === "quiet") {
    const started = formatWhen(merge.since, now);
    const recorded = formatWhen(new Date(lastSign(merge)).toISOString(), now);
    return {
      tone: "attention",
      text: `Adding finished work to the shared version has taken unusually long: ${work}. ${started && started !== recorded ? `It started at ${started}, and nothing` : "Nothing"} has been recorded for it since ${recorded}, more than ${MERGE_QUIET_LIMIT_MS / 60_000} minutes ago. It may have stopped.`,
      href
    };
  }
  const reviewers = merge.reviewers.map((name) => reviewerName(name).replace(/^The /, "the "));
  const reviewing = reviewers.length ? ` ${names(reviewers).replace(/^the /, "The ")} ${reviewers.length === 1 ? "is" : "are"} checking that the work fits with the rest.` : "";
  const checks = merge.checks.map((check) => ` The ${CHECK_LABEL[check.check]} ${check.check === "tests" ? "are" : "is"} running${since(check.since, now)}.`).join("");
  return { tone: "running", text: `Adding finished work to the shared version${since(merge.since, now)}: ${work}.${reviewing}${checks}`, href };
}

function switchLine(kind: "hold" | "pause", value: NowSwitch, tasks: NowTasks | undefined, now: Date): NowLine {
  const subject = kind === "hold" ? "New tasks are on hold" : "New work is paused";
  const held = tasks?.visible ? tasks.switchHeld : undefined;
  const effect =
    kind === "hold"
      ? held === undefined
        ? "No task starts until the hold ends."
        : held === 0
          ? "No task waits now, and none starts until the hold ends."
          : held === 1
            ? "1 task waits. It does not start until the hold ends."
            : `${held} tasks wait. None of them starts until the hold ends.`
      : `${held ? `${count(held, "task waits", "tasks wait")}. ` : ""}No task and no approved plan starts on its own until the pause ends. Work already under way carries on.`;
  const href = `/projects/{project}/autonomy#${kind === "hold" ? "hold-tasks" : "pause"}`;
  if (!value.since) {
    return { tone: "waiting", text: `${subject}: the setting could not be read, so the app treats it as on. ${effect}`, href };
  }
  const reason = quoteStored(value.reason);
  return { tone: "waiting", text: `${subject}${since(value.since, now)}. ${effect}`, href, ...(reason ? { quotes: [{ label: REASON_LABEL, text: reason }] } : {}) };
}

/** Why queued tasks wait, besides the hold or pause: said as "of them also" when a switch holds them all already. */
function taskLines(tasks: NowTasks, switchOn: boolean, now: Date): NowLine[] {
  const lines: NowLine[] = [];
  if (!tasks.visible) {
    // No count for a viewer who may not see the pipeline, but never silence while tasks are queued.
    const waiting = tasks.looksDone + (switchOn ? 0 : tasks.ownDate.count + tasks.declined + tasks.blocked);
    if (tasks.free || tasks.taken) lines.push({ tone: "waiting", text: "Tasks are queued and not on hold." });
    if (waiting) lines.push({ tone: "waiting", text: "Tasks are queued that wait for a later date or for a person." });
    // Each with its own reason: neither waits for a date or a person.
    if (tasks.lost) lines.push({ tone: "waiting", text: "Tasks are marked as in progress, but no session is recorded for them." });
    if (tasks.checkChanges) lines.push({ tone: "waiting", text: "Proposed changes to the regular checks are queued. They are handled apart from other tasks." });
    return lines;
  }
  const also = (n: number, one: string, many: string, alone: string) => (switchOn ? `${n} of them ${n === 1 ? one : many}` : alone);
  if (tasks.ownDate.count) {
    const first = tasks.ownDate.first && !tasks.ownDate.first.startsWith("9999") ? formatWhen(tasks.ownDate.first, now) : undefined;
    const n = tasks.ownDate.count;
    lines.push({ tone: "waiting", text: `${also(n, "also has", "also have", count(n, "task has", "tasks have"))} a later start date${first ? `; the earliest is ${first}` : ""}.` });
  }
  if (tasks.declined) {
    const n = tasks.declined;
    lines.push({ tone: "waiting", text: switchOn ? `${n} of them ${n === 1 ? "was" : "were"} also turned down.` : `${count(n, "task was", "tasks were")} turned down and ${n === 1 ? "does" : "do"} not start.` });
  }
  if (tasks.blocked) {
    const n = tasks.blocked;
    lines.push({ tone: "waiting", text: `${also(n, "also waits", "also wait", count(n, "task waits", "tasks wait"))} for a person's answer before ${n === 1 ? "it starts" : "they start"}.` });
  }
  if (tasks.lost) lines.push({ tone: "waiting", text: `${count(tasks.lost, "task is", "tasks are")} marked as in progress, but no session is recorded for ${tasks.lost === 1 ? "it" : "them"}.` });
  if (tasks.taken) lines.push({ tone: "waiting", text: `${count(tasks.taken, "task is", "tasks are")} marked as taken up by a plan or a session.` });
  if (tasks.looksDone) lines.push({ tone: "waiting", text: `${count(tasks.looksDone, "task looks", "tasks look")} already done and ${tasks.looksDone === 1 ? "waits" : "wait"} for a person's answer.` });
  if (tasks.checkChanges) lines.push({ tone: "waiting", text: `${count(tasks.checkChanges, "proposed change to the regular checks is", "proposed changes to the regular checks are")} queued. ${tasks.checkChanges === 1 ? "It is" : "They are"} handled apart from other tasks.` });
  if (tasks.free) {
    const reasons = tasks.recorded.slice(0, MAX_QUESTION_LINES).map((entry) => ({ label: `${REASON_LABEL} for ${inline(entry.title)}`, text: quoteStored(entry.reason) }));
    const more = tasks.recorded.length - reasons.length;
    const unnamed = more > 0 ? ` ${count(more, "more reason was", "more reasons were")} recorded; see the project page.` : "";
    lines.push({ tone: "waiting", text: `${count(tasks.free, "task is", "tasks are")} queued and not on hold.${unnamed}`, ...(more > 0 ? { href: "/projects/{project}" } : {}), ...(reasons.length ? { quotes: reasons } : {}) });
  }
  return lines;
}

/** "s-5 is being started.", or that it has taken unusually long once nothing is known of it for the limit. */
function startLines(starts: NowStart[], now: Date): NowLine[] {
  const late = (start: NowStart) => {
    const at = start.since ? new Date(start.since).getTime() : Number.NaN;
    return !Number.isNaN(at) && now.getTime() - at > START_QUIET_LIMIT_MS;
  };
  const going = starts.filter((start) => !late(start)).map((start) => start.sessionId);
  const lines: NowLine[] = going.length ? [{ tone: "running", text: `${names(going)} ${going.length === 1 ? "is" : "are"} being started.` }] : [];
  for (const start of starts.filter(late)) {
    lines.push({
      tone: "attention",
      text: `Starting ${start.sessionId} has taken unusually long: the last sign of it is from ${formatWhen(start.since, now)}, more than ${START_QUIET_LIMIT_MS / 60_000} minutes ago. It may have stopped.`
    });
  }
  return lines;
}

/** Finished work on its way to the main branch, as the app last recorded its try. */
function mainMoveLine(move: NowMainMove, now: Date): NowLine {
  const reason = move.reason ? quoteStored(move.reason) : "";
  const quotes = reason ? { quotes: [{ label: REASON_LABEL, text: reason }] } : {};
  const when = formatWhen(move.at, now);
  const notice = move.noticeId ? { href: `/dashboard?att_q=${encodeURIComponent(move.noticeId)}#attention` } : {};
  if (move.phase === "pushing") {
    // The push runs in one go (`fastForwardMain`, lib/git-runtime.ts), and its outcome is recorded at once: a record still
    // saying "pushing" is one that was cut off.
    return {
      tone: "attention",
      text: `Putting finished work on the main branch ${when ? `started at ${when}` : "is marked as started"}, and nothing has been recorded about it since. It may have stopped; the app tries again within about an hour.`
    };
  }
  if (move.phase === "refused" && move.nothingTakesItOut) {
    return {
      tone: "attention",
      text: `Finished work does not go to the main branch: the shared version holds work that was kept out before, and nothing is under way to take it out. The operator has to take it out before anything after it goes there.${when ? ` The app stopped at ${when}.` : ""}`,
      ...notice
    };
  }
  if (move.phase === "refused") {
    return { tone: "attention", text: `Finished work did not go to the main branch: the app stopped${when ? ` at ${when}` : ""} and left a notice that says why.`, ...notice, ...quotes };
  }
  if (move.notChecked) {
    return { tone: "waiting", text: `The app could not check whether finished work can go to the main branch. It recorded why${when ? ` at ${when}` : ""}, and looks again about once an hour.`, ...quotes };
  }
  return { tone: "waiting", text: `Finished work has not gone to the main branch yet. The app recorded why${when ? ` at ${when}` : ""}, and looks again about once an hour.`, ...quotes };
}

/**
 * "that a person said no to" only for a person's no (`refusedByPerson`); otherwise "that was refused": an undo of
 * combined work chosen in the day's question was never kept out before.
 */
const refusedBy = (byPerson: boolean) => (byPerson ? "that a person said no to" : "that was refused");

/** While a no is being carried out, the run adds no other finished work (`refusedUndoWaits`, lib/must-ask/main-door.ts). */
const NOTHING_ADDED = "No other finished work is added to the shared version until then.";
/** True whether the run goes on or is stopped: what stops it raises a notice of its own (`noteUndoWaits`). */
const BY_ITSELF = "The app does this by itself; if something stops it, a notice on this page says so.";

/** One no being carried out, by where it stands, and whether a person has to do anything. */
function undoLine(undo: NowTakingOut["undos"][number], now: Date): NowLine {
  const work = `Work of ${undo.sessionId} ${refusedBy(undo.byPerson)}`;
  const stage = undo.stage ?? { kind: "app" };
  if (stage.kind === "asked") {
    const id = encodeURIComponent(stage.decisionId);
    return { tone: "waiting", text: `${work} waits for a person's answer to the question about it. ${NOTHING_ADDED} A person has to answer that question.`, href: `/dashboard?dec_q=${id}#decision-${id}` };
  }
  if (stage.kind === "reask") {
    return { tone: "waiting", text: `${work} waits for a person's answer: the answer to the question about it could not be used (only a person's answer counts), so the app asks a person again at its next run. ${NOTHING_ADDED}` };
  }
  if (stage.kind === "later") {
    return { tone: "waiting", text: `${work} waits: a person answered "Not now" to the question about it, and the question comes back on a later day. No other finished work is added to the shared version until a person answers it otherwise or the change is out.` };
  }
  if (stage.kind === "answered") {
    return { tone: "waiting", text: `A person answered the question about the work of ${undo.sessionId} ${refusedBy(undo.byPerson)}; the answer is saved, and the app carries it out at its next run. ${NOTHING_ADDED} ${BY_ITSELF}` };
  }
  const taking = `${work} is being taken out of the shared version again${since(undo.since, now)}`;
  if (stage.kind === "checks") {
    const at = formatWhen(stage.at, now);
    return { tone: "waiting", text: `${taking}, but the project's checks did not pass on it or could not be run. The app tries again ${at ? `after ${at}` : "at its next run"}. No other finished work is added to the shared version until the change is out. ${BY_ITSELF}` };
  }
  return { tone: "waiting", text: `${taking}. ${NOTHING_ADDED} ${BY_ITSELF}` };
}

function takingOutLines(taking: NowTakingOut | undefined, tasks: NowTasks | undefined, now: Date): NowLine[] {
  const lines: NowLine[] = [];
  for (const undo of (taking?.undos ?? []).slice(0, MAX_RUN_LINES)) lines.push(undoLine(undo, now));
  const more = (taking?.undos ?? []).slice(MAX_RUN_LINES);
  if (more.length) {
    // "The app does this by itself" only where none of them needs a person: an open question, "Not now", or an answer
    // that could not be used (asked again) each does.
    const people = more.filter((undo) => undo.stage?.kind === "asked" || undo.stage?.kind === "reask" || undo.stage?.kind === "later").length;
    lines.push({
      tone: "waiting",
      text: `Work of ${count(more.length, "more session", "more sessions")} ${refusedBy(more.every((undo) => undo.byPerson))} is being taken out again or waits for an answer. ${people ? `${people === more.length ? (people === 1 ? "It waits" : "All of it waits") : `${people} of them ${people === 1 ? "waits" : "wait"}`} for a person's answer in "Needs your decision" below.` : BY_ITSELF}`,
      ...(people ? { href: "#decisions" } : {})
    });
  }
  // Asked for by the app itself, as its own notice says it (`noteClash`, lib/must-ask/main-door.ts).
  if (taking?.appOwn) lines.push({ tone: "waiting", text: "Work that must not go live is being taken out of the shared version again." });
  // Whose no it carries out is not known: never said to be a person's.
  if (taking?.other) lines.push({ tone: "waiting", text: `${taking.other === 1 ? "A change that was refused is" : `${taking.other} changes that were refused are`} being taken out of the shared version again.` });
  const agents = [...(tasks?.undoTasks ?? [])].sort((one, other) => (one.since < other.since ? -1 : one.since > other.since ? 1 : 0));
  if (agents.length) {
    const first = since(agents[0]!.since, now);
    const person = agents.every((agent) => agent.byPerson);
    const change = person ? "a person said no to" : "that was refused";
    lines.push({
      tone: "waiting",
      text: tasks?.visible
        ? agents.length === 1
          ? `There is a task for an agent to take out a change ${change}${first ? `,${first}` : ""}.`
          : `There are ${agents.length} tasks for agents to take out changes ${person ? "a person said no to" : "that were refused"}${first ? `, the first${first}` : ""}.`
        : `There is at least one task for an agent to take out a change ${change}${first ? `, the first${first}` : ""}.`
    });
  }
  return lines;
}

/** Finished work held for the day's question, and work that waits because it contains such work. */
function heldLines(facts: ProjectNowFacts, now: Date): NowLine[] {
  const lines: NowLine[] = [];
  const held = facts.heldForDay;
  const it = (ids: readonly string[]) => (ids.length === 1 ? "it" : "them");
  if (held?.yes.length) {
    const one = held.yes.length === 1;
    lines.push({
      tone: "waiting",
      text: `The finished work of ${names(held.yes)} waits for a person's yes in the day's question before ${one ? "it is" : "they are"} added to the shared version${since(held.firstSince, now).replace(/^ since/, `, ${one ? "held" : "the first held"} since`)}.`,
      href: "#decisions"
    });
  }
  if (held?.ownersWaiting?.length) {
    lines.push({ tone: "waiting", text: `The finished work of ${names(held.ownersWaiting)} is held for a person's yes, but an owner could not look at ${it(held.ownersWaiting)} yet and tries again first.` });
  }
  if (held?.answered?.length) {
    lines.push({ tone: "waiting", text: `The answer to the day's question about the finished work of ${names(held.answered)} is still to be carried out. The app tries again by itself.` });
  }
  if (held?.retrying?.length) {
    lines.push({ tone: "waiting", text: `The finished work of ${names(held.retrying)} is held because the app could not check everything about ${it(held.retrying)}. The app tries to check ${it(held.retrying)} again by itself.` });
  }
  if (held?.unchecked.length) {
    const them = it(held.unchecked);
    // `retryUncheckedHolds` (lib/integration.ts): an hour after a failure at first, doubling, at most 20 hours apart.
    lines.push({
      tone: "waiting",
      text: `The finished work of ${names(held.unchecked)} is held because the app could not check everything about ${them}, even after trying again. The app looks at ${them} again by itself, less often each time and then about once a day. The day's question asks about ${them}, but no answer there lets ${them} in.`
    });
  }
  for (const [ids, what] of [
    [held?.refused ?? [], "work a person said no to"],
    [held?.keptBefore ?? [], "work that was kept out before"]
  ] as const) {
    if (!ids.length) continue;
    const one = ids.length === 1;
    lines.push({ tone: "waiting", text: `The finished work of ${names([...ids])} contains ${what}, so ${one ? "it is" : "they are"} held. The day's question asks about ${it(ids)}, but no answer there lets ${it(ids)} in.` });
  }
  for (const behind of facts.waitsBehind ?? []) {
    lines.push({ tone: "waiting", text: `The finished work of ${names(behind.waiting)} is not added yet: ${behind.waiting.length === 1 ? "it contains" : "they contain"} work of ${behind.sessionId} that still waits itself.` });
  }
  return lines;
}

/** Completed work not on GitHub yet, and why. */
/** A link to one question in "Needs your decision" that finds it on any page of that list, as notices link (`dec_q`). */
export function questionHref(decisionId: string): string {
  return `/dashboard?dec_q=${encodeURIComponent(decisionId)}#decision-${encodeURIComponent(decisionId)}`;
}

/**
 * Completed work not on GitHub yet, and why: what needs a person first (a question to answer, a branch an administrator
 * looks at), then what the app does by itself. Each line says whether anyone has to act.
 */
function publishingLines(publishing: NowPublishing | undefined): NowLine[] {
  if (!publishing) return [];
  const lines: NowLine[] = [];
  const { unchecked, cannotCheck, needsYes } = publishing;
  // The branch, not the work: once merged, the work itself is on GitHub with the shared version (review of 06371662).
  const branch = (id: string) => `The branch of ${id}`;
  const sessionHref = (id: string) => `/projects/{project}/sessions/${encodeURIComponent(id)}`;
  const asked = needsYes.filter((one) => one.decisionId);
  for (const one of asked.slice(0, MAX_RUN_LINES)) {
    lines.push({ tone: "waiting", text: `${branch(one.sessionId)} waits for a person's yes before it is published on GitHub. A person has to answer the question about it.`, href: questionHref(one.decisionId!) });
  }
  if (asked.length > MAX_RUN_LINES) {
    lines.push({ tone: "waiting", text: `The branches of ${count(asked.length - MAX_RUN_LINES, "more session wait", "more sessions wait")} for a person's yes before they are published on GitHub. A person has to answer the questions about them in "Needs your decision" below.`, href: "#decisions" });
  }
  for (const id of cannotCheck.slice(0, MAX_RUN_LINES)) {
    lines.push({ tone: "attention", text: `${branch(id)} is not on GitHub: the app cannot tell which version it would publish, so it cannot check it. An administrator needs to look at the branch.`, href: sessionHref(id) });
  }
  if (cannotCheck.length > MAX_RUN_LINES) {
    lines.push({ tone: "attention", text: `The branches of ${count(cannotCheck.length - MAX_RUN_LINES, "more session are", "more sessions are")} not on GitHub for the same reason. An administrator needs to look at them.` });
  }
  // No open question: it was answered or closed without a yes that covers this version, and the app's pass does not ask
  // the same question again (`requestDecision` finds the closed one); "Push branch" asks anew (`requestDecisionAgain`).
  const closed = needsYes.filter((one) => !one.decisionId).map((one) => one.sessionId);
  for (const id of closed.slice(0, MAX_RUN_LINES)) {
    lines.push({ tone: "attention", text: `${branch(id)} is not on GitHub: it holds something only a person decides before it is published, and no question about it is open. A person can press "Push branch" on its page to be asked again.`, href: sessionHref(id) });
  }
  if (closed.length > MAX_RUN_LINES) {
    lines.push({ tone: "attention", text: `The branches of ${count(closed.length - MAX_RUN_LINES, "more session are", "more sessions are")} not on GitHub, with no question about them open. A person can press "Push branch" on each session's page to be asked again.` });
  }
  if (unchecked.length) {
    const one = unchecked.length === 1;
    lines.push({ tone: "waiting", text: `${one ? "The branch" : "The branches"} of ${names(unchecked)} ${one ? "is" : "are"} not on GitHub yet: the app has not checked ${one ? "it" : "them"} yet. It does so by itself on its next pass, then publishes ${one ? "it" : "them"} or asks a person first. Nobody has to do anything yet.` });
  }
  return lines;
}

/** The server's updates of the app. */
function serverUpdateLines(update: NowServerUpdate | undefined, now: Date): NowLine[] {
  const lines: NowLine[] = [];
  const state = update?.updater?.state;
  if (state === "updating") lines.push({ tone: "running", text: `The server is updating the app now. Its last step was recorded at ${formatWhen(update!.updater!.at, now)}.` });
  // What the request stops, as lib/host-updater/quiesce.ts lists it; no end is promised, since the updater may end it sooner or ask again.
  if (update?.quiesced) {
    lines.push({
      tone: "waiting",
      text: "The server has asked the app to start nothing new so that it can update the app: no plan, session, review, check or workflow step starts, and no finished work is added to the shared version. Work already under way carries on; a person can still write to an agent, and investigations still start."
    });
  }
  if (state === "switched_off") lines.push({ tone: "waiting", text: "Automatic updates of the app are switched off on the server, so it is not updated by itself.", href: "/projects/{project}" });
  if (state === "needs_person") {
    lines.push({ tone: "attention", text: "The server does not update the app by itself now, and only a person can change that. The Server Updates part of this project's page says why.", href: "/projects/{project}" });
  }
  if (state === "stale") {
    lines.push({ tone: "attention", text: `The server has not reported on updates since ${formatWhen(update!.updater!.at, now)}, so its automatic updates may have stopped.`, href: "/projects/{project}" });
  }
  return lines;
}

/** The lines for one project, in the order the panel shows them: what runs, then what waits and why. */
export function describeProject(facts: ProjectNowFacts, now: Date): NowLine[] {
  if (facts.readFailed) return [{ tone: "attention", text: READ_FAILED }];
  const lines: NowLine[] = [];
  const link = (line: NowLine) => (line.href ? { ...line, href: line.href.replace("{project}", encodeURIComponent(facts.projectId)) } : line);

  // What runs.
  if (facts.working) lines.push({ tone: "running", text: `Work is running in ${count(facts.working, "session", "sessions")}.` });
  lines.push(...startLines(facts.starting ?? [], now));
  const reflections = facts.reflections;
  if (reflections?.running.length) lines.push({ tone: "running", text: `The app is looking back at ${names(reflections.running)} to find improvements.` });
  for (const plan of facts.plansBeingWritten.slice(0, MAX_RUN_LINES)) {
    const title = plan.title ? `: ${inline(plan.title)}` : "";
    lines.push({ tone: "running", text: plan.sessionId ? `The plan of ${plan.sessionId} is being written or revised${title}.` : `A plan is being written${title}.` });
  }
  if (facts.plansBeingWritten.length > MAX_RUN_LINES) lines.push({ tone: "running", text: `${count(facts.plansBeingWritten.length - MAX_RUN_LINES, "more plan is", "more plans are")} being written.` });
  const merging = new Set(facts.merges.map((merge) => merge.sessionId));
  const mergeReviewers = new Set(facts.merges.flatMap((merge) => merge.reviewers.map((name) => `${merge.sessionId}:${name}`)));
  for (const merge of facts.merges) lines.push(link(mergeLine(merge, now)));
  // An owner reviewing a merge is named on the merge's line.
  const running = facts.runs.filter((run) => run.status === "running" && !(run.ownerKind === "review" && run.sessionId && mergeReviewers.has(`${run.sessionId}:${run.name}`)));
  for (const run of running.slice(0, MAX_RUN_LINES)) lines.push(runLine(run, now));
  if (running.length > MAX_RUN_LINES) lines.push({ tone: "running", text: `${count(running.length - MAX_RUN_LINES, "more review or check is", "more reviews or checks are")} running.` });
  for (const check of facts.checks.filter((entry) => !(entry.of === "merge" && entry.sessionId && merging.has(entry.sessionId)))) {
    const whose =
      check.of === "merge"
        ? `to check that the finished work${check.sessionId ? ` of ${check.sessionId}` : ""} fits with the rest`
        : check.of === "undo"
          ? "on taking out work that was refused"
          : `on the work${check.sessionId ? ` of ${check.sessionId}` : ""}`;
    lines.push({ tone: "running", text: `The app is running the ${CHECK_LABEL[check.check]} ${whose}${since(check.since, now)}.` });
  }
  if (facts.investigations) lines.push({ tone: "running", text: `${count(facts.investigations, "investigation is", "investigations are")} running.` });

  // What waits, and why.
  const switchOn = Boolean(facts.hold || facts.pause);
  if (facts.hold) lines.push(link(switchLine("hold", facts.hold, facts.tasks, now)));
  if (facts.pause) lines.push(link(switchLine("pause", facts.pause, facts.hold ? undefined : facts.tasks, now)));
  const usage = facts.usageLimit;
  // Only a limit with a readable end holds new work back (`NowUsageLimit`).
  const limited = usage && "until" in usage ? usage : undefined;
  const waitsToStart = Boolean(facts.tasks?.free || facts.startWaits.length || facts.plansWaitingToBeWritten);
  if (usage && waitsToStart) {
    const until = limited ? formatWhen(limited.until, now) : undefined;
    lines.push({
      tone: "waiting",
      text: until ? `Claude's usage limit is reached; the app tries again after ${until}.` : "Claude's usage limit is recorded, but the app cannot tell when it ends. New work still starts; only a few retries wait while it stays so."
    });
  }
  // While a usage limit with a readable end holds, it is why waiting work waits: older recorded reasons are not shown.
  if (facts.tasks) lines.push(...taskLines(limited ? { ...facts.tasks, recorded: [] } : facts.tasks, switchOn, now).map(link));
  lines.push(...takingOutLines(facts.takingOut, facts.tasks, now));
  // A stop recorded before a no's undo was filed would contradict the line about that undo: said without its old reason.
  const takingOut = Boolean(facts.takingOut?.undos.length);
  if (facts.mainMove) lines.push(link(mainMoveLine(takingOut && facts.mainMove.nothingTakesItOut ? { ...facts.mainMove, nothingTakesItOut: undefined, reason: undefined } : facts.mainMove, now)));
  lines.push(...serverUpdateLines(facts.serverUpdate, now).map(link));
  if (facts.mergeAttention) lines.push({ tone: "attention", text: "Something about the shared version needs a person.", quotes: [{ label: "The app's note", text: quoteStored(facts.mergeAttention) }] });
  if (facts.mergeQueue.count) {
    const more = facts.merges.length ? "more " : "";
    const queued = count(facts.mergeQueue.count, `${more}piece of accepted work waits`, `${more}pieces of accepted work wait`);
    const first = since(facts.mergeQueue.firstSince, now);
    lines.push({ tone: "waiting", text: `${queued} to be added to the shared version${first ? `, ${facts.mergeQueue.count > 1 ? "the first" : "queued"}${first}` : ""}.` });
  }
  if (facts.mergeWaitsForPerson) {
    lines.push({ tone: "waiting", text: `${count(facts.mergeWaitsForPerson, "piece of accepted work waits", "pieces of accepted work wait")} for a person before ${facts.mergeWaitsForPerson === 1 ? "it is" : "they are"} added to the shared version.` });
  }
  lines.push(...heldLines(facts, now));
  lines.push(...publishingLines(facts.publishing).map(link));
  if (facts.sentBackIdle?.length) {
    const one = facts.sentBackIdle.length === 1;
    lines.push({
      tone: "attention",
      text: `The finished work of ${names(facts.sentBackIdle)} was sent back to ${one ? "its agent" : "their agents"}, but ${one ? "the session is" : "the sessions are"} not running.`
    });
  }
  if (facts.keptOut) {
    const redone = facts.keptOutRedone ?? 0;
    const again = !redone
      ? ""
      : redone === facts.keptOut
        ? redone === 1
          ? " There is a task to do it again without the part that was refused."
          : " There are tasks to do them again without the parts that were refused."
        : redone === 1
          ? " For 1 of them there is a task to do it again without the part that was refused."
          : ` For ${redone} of them there are tasks to do them again without the parts that were refused.`;
    lines.push({ tone: "waiting", text: `${count(facts.keptOut, "piece of finished work is", "pieces of finished work are")} kept out of the shared version until a person accepts ${facts.keptOut === 1 ? "it" : "them"} as finished again.${again}` });
  }
  // The app tries to continue these on its own, but not always (lib/autonomy/recovery.ts postpones or asks a person), so no promise.
  if (facts.interrupted.length) {
    const one = facts.interrupted.length === 1;
    lines.push({ tone: "waiting", text: `${names(facts.interrupted)} stopped in the middle of ${one ? "its" : "their"} work and ${one ? "has" : "have"} not continued yet.` });
  }
  // What comes after a turn differs (a check, an owner's review, a question, nothing yet), so only what is known is said.
  if (facts.betweenTurns.length) {
    const one = facts.betweenTurns.length === 1;
    lines.push({ tone: "waiting", text: `The ${one ? "agent" : "agents"} in ${names(facts.betweenTurns)} ${one ? "is" : "are"} not working right now.` });
  }
  if (facts.plansWaitingToBeWritten) lines.push({ tone: "waiting", text: `${count(facts.plansWaitingToBeWritten, "plan waits", "plans wait")} for ${facts.plansWaitingToBeWritten === 1 ? "its" : "their"} turn to be written.` });
  if (facts.unfinishedPlans?.length) {
    const one = facts.unfinishedPlans.length === 1;
    lines.push({ tone: "waiting", text: `The ${one ? "plan" : "plans"} of ${names(facts.unfinishedPlans)} ${one ? "is" : "are"} not finished yet.` });
  }
  if (facts.plansToApprove) {
    const whose = facts.mayApprovePlans ? "your" : "a person's";
    lines.push(link({ tone: "waiting", text: `${count(facts.plansToApprove, "plan waits", "plans wait")} for ${whose} approval in Sessions.`, href: "/projects/{project}/sessions?status=approved" }));
  }
  if (facts.unapprovedPlans) {
    lines.push(link({ tone: "waiting", text: `${count(facts.unapprovedPlans, "session is", "sessions are")} in planning: nobody has approved ${facts.unapprovedPlans === 1 ? "its" : "their"} plan yet.`, href: "/projects/{project}/sessions?status=refining" }));
  }
  if (limited && facts.startWaits.length) {
    const total = facts.startWaits.reduce((sum, wait) => sum + wait.count, 0);
    lines.push({ tone: "waiting", text: `${count(total, "approved plan waits", "approved plans wait")} to start.` });
  } else {
    for (const wait of facts.startWaits) {
      const reason = quoteStored(wait.reason);
      lines.push({ tone: "waiting", text: `${count(wait.count, "approved plan waits", "approved plans wait")} to start.`, ...(reason ? { quotes: [{ label: REASON_LABEL, text: reason }] } : {}) });
    }
  }
  if (reflections?.queued.length) {
    lines.push({ tone: "waiting", text: `Looking back at ${names(reflections.queued)} to find improvements waits for its turn.` });
  }
  if (reflections?.stale.length) {
    const one = reflections.stale.length === 1;
    lines.push({ tone: "waiting", text: `Looking back at ${names(reflections.stale)} to find improvements is marked as unfinished, but ${one ? "it is not" : "none of them is"} running or waiting in the app now.` });
  }
  const queuedRuns = facts.runs.filter((run) => run.status === "queued").length;
  if (queuedRuns) lines.push({ tone: "waiting", text: `${count(queuedRuns, "review or check waits", "reviews or checks wait")} to start.` });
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

/** Queued tasks for the Running Sessions card: held ones are "on hold"; those that may start or are being planned are "queued". */
export function taskCardParts(queued: number, onHold: number): string[] {
  const free = queued - onHold;
  return [onHold ? `${count(onHold, "task", "tasks")} on hold` : "", free > 0 ? `${count(free, "task", "tasks")} queued` : ""].filter(Boolean);
}

/** Merges for the Running Sessions card, judged as the panel judges them. */
export function mergeCardParts(merges: NowMerge[], now: Date): string[] {
  const of = (state: ReturnType<typeof mergeState>) => merges.filter((merge) => mergeState(merge, now) === state).length;
  const [going, quiet, unknown] = [of("going"), of("quiet"), of("unknown")];
  return [
    going ? `${going} finished ${going === 1 ? "piece" : "pieces"} of work being added to the shared version` : "",
    quiet ? `${count(quiet, "addition to the shared version has", "additions to the shared version have")} taken unusually long` : "",
    unknown ? `${count(unknown, "addition to the shared version is", "additions to the shared version are")} in a state the app cannot read` : ""
  ].filter(Boolean);
}
