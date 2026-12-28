/**
 * The app moves the default branch itself (docs/decisions/0061-unattended-updates.md). At most once an hour, and only
 * while the project's "Merging into main" rule is Automatically, it fast-forwards GitHub's default branch, never forced,
 * to the newest commit of rf/integration that:
 * - lies on rf/integration's first-parent line after the default branch's tip (as GitHub has both), so the move is a
 *   fast-forward,
 * - the door to main allows (lib/must-ask/main-door.ts, decision 0062), from the tip just read from GitHub. Whether each
 *   step is the app's own (a merge or revert it made, or a records commit it wrote after one) is decided there and
 *   nowhere else: `newestForMain` bounds the commits looked at, and `mayGoToMain` is asked about each one before its CI
 *   is. A door that refuses, fails or cannot answer moves nothing.
 * - passed GitHub CI on exactly that commit (every push run of the CI workflow on rf/integration, newest attempt): since
 *   the app writes a records commit on top of almost every merge and pushes that tip, this is usually the records commit,
 * - and has no finding of a must-ask guard (`MAIN_MOVE_GUARDS`) against it.
 * The push uses the GitHub access the app already pushes rf/integration with, and refuses protected-file changes
 * (lib/git-network.ts `fastForwardDefaultBranchOnGitHub`).
 */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { autopilotActorUserId, loadPolicy } from "@/lib/autonomy/policy-store";
import { mustAskReason } from "@/lib/delegate/must-ask";
import { COULD_NOT_JUDGE, effectsBeingUndone, HOLDS_REFUSED, HOLDS_WAITING, mayGoToMain, newestForMain, OWNERS_WAIT_DAYS, refusalWorkOpen, UNREAD_CHANGE, WAITS_FOR_YES, withDoorSeries } from "@/lib/must-ask/main-door";
import type { MainDoorAction, MainDoorVerdict } from "@/lib/must-ask/main-door";
import type { AttentionItem } from "@/lib/types";
import { fetchGithubWorkflowRuns } from "@/lib/github";
import type { GithubWorkflowRunSummary } from "@/lib/github";
import type { DefaultBranchMove } from "@/lib/git-network";
import { fastForwardMain, inspectMainMove } from "@/lib/git-runtime";
import type { GitRuntimeMode, RuntimeFailure, RuntimeResult } from "@/lib/git-runtime";
import { INTEGRATION_BRANCH, isCommitId } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { noteOver } from "@/lib/notices/store";
import { redactText } from "@/lib/playbooks/text";
import {
  createAttentionItem,
  getGithubAuthorization,
  getParentRepositoryByProjectId,
  listAllProjects,
  listAttentionItems,
  listSessionsForProject,
  mainMoveKey,
  readMetadataValue,
  writeMetadataValue
} from "@/lib/mock-db";

const logger = getLogger("main-move");

export const MAIN_MOVE_INTERVAL_MS = 60 * 60_000;
/** The workflow whose runs count as "passed GitHub CI". */
export const CI_WORKFLOW = ".github/workflows/ci.yml";
/**
 * Commits of rf/integration whose CI is looked up one by one per attempt, newest first, after one request that lists the
 * newest push runs of the branch (`CI_LISTED`): only for commits with no run in that list, and never again for one whose
 * own lookup found a failed run or none at all (`ciNever`), so each attempt goes further back.
 */
const MAX_CI_LOOKUPS = 5;
/**
 * Commits after the newest one the door found (`newestForMain`, which judges only a few commits) that are asked about per
 * attempt, newest first, each with tests that passed in the listed runs: one of them may go too, as where later work took
 * out again what holds an early part, or one the search passed over. A judgement the door made before is quick, as it
 * remembers what it read (lib/must-ask/main-door.ts, lib/must-ask/effects.ts).
 */
export const MAX_WHOLE_TRIES = 10;
const CI_LISTED = 100;
const MAX_CI_NEVER_KEPT = 1000;
const MAX_MOVES_KEPT = 20;
/** A wait for GitHub that lasted this long is told to a person once (`noteLongWait`). */
export const LONG_WAIT_MS = 24 * 60 * 60_000;

export interface MainMoveRecord {
  /** When the last attempt started; at most one an hour. */
  lastAttemptAt?: string;
  /** "pushing" is written before the push: a restart finds it and the next attempt starts from GitHub's state again. */
  phase?: "pushing" | "moved" | "waiting" | "refused";
  from?: string;
  to?: string;
  reason?: string;
  at?: string;
  moves?: { from: string; to: string; at: string }[];
  /** Since when the move waits for the same reason (`reason`), while `phase` is "waiting". */
  waitingSince?: string;
  /** The `waitingSince` of the wait a person was told about (`noteLongWait`): told once per wait. */
  longWaitTold?: string;
  /** Commits of rf/integration whose own CI lookup found a failed run or none: not looked up again. */
  ciNever?: string[];
}

export interface MainMoveGuardInput {
  projectId: string;
  from: string;
  to: string;
  /** The first-parent commits from `from` (exclusive) to `to`, oldest first. */
  chain: readonly string[];
  /** Sessions whose merges are in `chain`, for the audit's words only: which commits may go is the door's to say. */
  sessionIds: readonly string[];
}
export interface MainMoveFinding {
  guard: string;
  reason: string;
}
export type MainMoveGuard = (input: MainMoveGuardInput) => MainMoveFinding[];

const COMMIT_ID = /^[0-9a-f]{40}$/;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");

/**
 * Whether an open item is, in full, the door to main's own daily question about what waits before main
 * (`raiseMainDoorQuestions`, lib/must-ask/main-door.ts): `undefined` when it is not one at all, `false` when it says it is
 * one but cannot be read as one (it then stops the move).
 */
export function doorsOwnQuestion(item: AttentionItem): boolean | undefined {
  const action = item.decision?.action as Partial<MainDoorAction> | undefined;
  if (action?.topic !== "main_door") return undefined;
  const effects = item.decision?.mustAsk;
  if (item.kind !== "decision" || action.type !== "record_only" || !COMMIT_ID.test(action.main ?? "") || !COMMIT_ID.test(action.tip ?? "")) return false;
  if (!strings(action.files) || !strings(action.culprits) || !Array.isArray(effects) || !effects.length) return false;
  const fingerprints = new Set(effects.map((effect) => (typeof effect?.fingerprint === "string" ? effect.fingerprint : "")));
  if (fingerprints.has("")) return false;
  const groups = action.groups;
  if (groups !== undefined && (!Array.isArray(groups) || !groups.length || !groups.every((group) => group && strings(group.files) && strings(group.culprits) && strings(group.fingerprints) && group.fingerprints.every((fingerprint) => fingerprints.has(fingerprint))))) return false;
  return true;
}

/**
 * Any open question to a person in the project that the must-ask filter marks stands against the move, whatever work it
 * names: a question can be about the move's work without naming its session or commit (a task, a plan, a feature).
 * Except the door's own daily question about what waits before main (decided by the operator session on 2026-12-27, a
 * weakening of this guard that no person has accepted, docs/security/change-log.md): the door judges each commit against
 * the effects on the must-ask list that such a question asks about (`mayGoToMain`, asked about every candidate), and
 * refuses any commit that holds work still waiting for a person, a held merge among it, however it came there
 * (`waitingWork`), so this guard added nothing there and only stopped work the door allows for as long as the question was
 * open. That covers a question with a group about a held merge too: such work is not combined, work that brings it in is
 * held by the integration worker (`heldWorkIn`), and the door refuses it by itself (tests/main-move-real.test.ts, "keeps a
 * session's held work out of main"). One that names itself the door's question but cannot be read as one still stops the
 * move, also when its words would not.
 */
export const openMustAskQuestions: MainMoveGuard = ({ projectId }) =>
  listAttentionItems({ projectIds: [projectId], status: "open" })
    .filter((item) => item.kind === "decision" || doorsOwnQuestion(item) !== undefined)
    .flatMap((item) => {
      const own = doorsOwnQuestion(item);
      if (own === true) return [];
      if (own === false) return [{ guard: "open_must_ask_question", reason: "a question about finished work that waits before going live could not be read, so the app cannot tell what it asks (it is on the Dashboard)" }];
      return mustAskReason({ texts: [item.detail, item.recommendation ?? ""], titles: [item.title] }) !== undefined
        ? [{ guard: "open_must_ask_question", reason: `the question "${item.title.slice(0, 120)}" is still open, and only a person can answer it (it is on the Dashboard)` }]
        : [];
    });

/**
 * Must-ask guards. Each returns its findings; any finding stops the move. The must-ask guards of the delegate's work add
 * theirs here; a guard that throws stops the move too.
 */
export const MAIN_MOVE_GUARDS: MainMoveGuard[] = [openMustAskQuestions];

export type MainMoveResult = { state: "moved"; from: string; to: string } | { state: "skipped" | "waiting" | "refused"; reason: string };

export interface MainMoveDeps {
  now?: () => number;
  mode?: GitRuntimeMode;
  inspect?: (input: Parameters<typeof inspectMainMove>[0]) => RuntimeResult<DefaultBranchMove> | RuntimeFailure;
  push?: (input: Parameters<typeof fastForwardMain>[0]) => RuntimeResult<null> | RuntimeFailure;
  runs?: typeof fetchGithubWorkflowRuns;
  guards?: readonly MainMoveGuard[];
  /** The door to main; the real one (lib/must-ask/main-door.ts) when absent. */
  door?: MainMoveDoor;
}

/** What the move asks the door: the newest commit that may go, and then the one chosen. */
export interface MainMoveDoor {
  newest: (projectId: string, main: string) => Promise<MainDoorVerdict | undefined>;
  check: (input: { projectId: string; commit: string; main: string }) => Promise<MainDoorVerdict>;
  /** Whether taking out the work a person said no to that `commit` holds is still under way (`refusalWorkOpen`); absent: taken as under way. */
  refusalOpen?: (projectId: string, commit: string) => boolean;
}

function realDoor(mode?: GitRuntimeMode): MainMoveDoor {
  return { newest: (projectId, main) => newestForMain(projectId, main, { mode }), check: (input) => mayGoToMain(input, { mode }), refusalOpen: (projectId, commit) => refusalWorkOpen(projectId, commit, mode) };
}

/** Said once while it lasts: the door could not answer, so nothing went live. */
function noteDoorUnavailable(projectId: string, why: string): void {
  logger.warn("the door to main could not answer", { projectId, why });
  createAttentionItem({
    projectId,
    severity: "warning",
    title: "Finished work is not going live: the app could not check it",
    detail:
      "Before finished work goes to the main branch, the app checks that nothing in it still waits for your answer to one of the questions only you decide. This time the check itself did not work, so nothing went to the main branch and the live app was not changed. Nothing is lost: the work stays where it is.",
    recommendation: "Nothing to do now: the app tries again within the hour. If this notice comes back for a day, tell the person who looks after the factory's server.",
    link: `/projects/${projectId}/autonomy`,
    key: "main-move/door-unavailable"
  });
}

export function readMainMoveRecord(projectId: string): MainMoveRecord {
  try {
    const parsed = JSON.parse(readMetadataValue(mainMoveKey(projectId)) ?? "{}") as MainMoveRecord;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveRecord(projectId: string, record: MainMoveRecord): void {
  writeMetadataValue(mainMoveKey(projectId), JSON.stringify(record));
}

/** The project's sessions by the commit of their merge, to name them in the audit; it decides nothing. */
function sessionsByMerge(projectId: string): Map<string, string> {
  const merges = new Map<string, string>();
  for (const session of listSessionsForProject(projectId)) {
    const commit = session.integrationState?.mergedCommit;
    if (commit && isCommitId(commit)) merges.set(commit, session.id);
  }
  return merges;
}

type CiState = "success" | "pending" | "failed" | "unreachable";

/** The push runs of the CI workflow on rf/integration of this repository on exactly `commit`. */
function ciRunsOf(runs: readonly GithubWorkflowRunSummary[], commit: string, repository: string): GithubWorkflowRunSummary[] {
  return runs.filter((run) => run.path === CI_WORKFLOW && run.headSha === commit && run.event === "push" && run.branch === INTEGRATION_BRANCH && run.headRepository.toLowerCase() === repository.toLowerCase());
}

/** Every push run of the CI workflow on rf/integration of this repository on exactly `commit`, newest attempt. */
export function ciStateOf(runs: readonly GithubWorkflowRunSummary[], commit: string, repository: string): CiState {
  const mine = ciRunsOf(runs, commit, repository);
  const done = mine.filter((run) => run.status === "completed");
  if (done.some((run) => run.conclusion !== "success")) return "failed";
  if (!done.length || done.length < mine.length) return "pending";
  return "success";
}

function finish(projectId: string, record: MainMoveRecord, result: MainMoveResult, now: number, onGitHub = false): MainMoveResult {
  const at = new Date(now).toISOString();
  // The day's notice about a wait on GitHub is over once the move no longer waits on GitHub (`waitOnGitHub`).
  if (!onGitHub && result.state !== "skipped" && result.state !== "moved") {
    for (const item of listAttentionItems({ projectIds: [projectId], status: "open" })) {
      if (item.key === "main-move/waiting-long") noteOver(item.id, "The finished work no longer waits for GitHub to answer; what it waits for now is shown on the Autonomy page.", new Date(now), true);
      const lasting = LASTING_WAITS.find(({ key }) => key === item.key);
      if (lasting && !(result.state === "waiting" && result.reason === lasting.reason)) noteOver(item.id, "The finished work no longer waits for this; what it waits for now is shown on the Autonomy page.", new Date(now), true);
    }
  }
  if (result.state === "moved") {
    const moves = [...(record.moves ?? []), { from: result.from, to: result.to, at }].slice(-MAX_MOVES_KEPT);
    saveRecord(projectId, { ...record, phase: "moved", from: result.from, to: result.to, reason: undefined, at, moves, waitingSince: undefined });
  } else if (result.state === "waiting") {
    // The same wait goes on: since when is kept, so that a long one is told (`noteLongWait`).
    const same = record.phase === "waiting" && record.reason === result.reason && record.waitingSince;
    saveRecord(projectId, { ...record, phase: "waiting", reason: result.reason, at, waitingSince: same ? record.waitingSince : at });
  } else if (result.state !== "skipped") {
    saveRecord(projectId, { ...record, phase: result.state, reason: result.reason, at, waitingSince: undefined });
  } else {
    saveRecord(projectId, record);
  }
  return result;
}

/** What a person can do about a refusal. */
const ASK_CODE_PERSON = "Tell the person who looks after the factory's code about this notice; until it is sorted out, finished work stays where it is.";

/** The move waits because the door could not read or judge the newest work: it tries again at each run. */
export const UNCHECKED_WAIT = "the app could not read or check all of the newest finished work, so it cannot tell yet whether a person must look at it; it tries again at its next run";
/**
 * The door waits for a person's yes, but no question of the door is open: said as it is. The owners may look first for up
 * to OWNERS_WAIT_DAYS before the daily question asks, so a person is told only once it lasted a day longer (`waitTold`).
 */
export const UNASKED_WAIT = "the waiting work needs a person's answer first, but no question about it is open at the moment";

/** Waits that are not on GitHub and that a person is told about once they have lasted `after` ms (`waitTold`). */
const LASTING_WAITS = [
  {
    key: "main-move/unchecked-long",
    reason: UNCHECKED_WAIT,
    after: LONG_WAIT_MS,
    title: "Finished work has waited a day because the app could not check it",
    detail: "For a day now the app could not read or check all of the newest finished work, so it cannot tell whether a person must look at it, and nothing goes to the main branch. It keeps trying every hour. Nothing is lost: the work waits where it is, and the live app keeps the version it has."
  },
  {
    key: "main-move/unasked-long",
    reason: UNASKED_WAIT,
    after: (OWNERS_WAIT_DAYS + 1) * LONG_WAIT_MS,
    title: "Finished work waits for an answer that no question asks",
    detail: `For ${OWNERS_WAIT_DAYS + 1} days now the app has found that the newest finished work needs a person's answer before it goes to the main branch, but no question about it is open, so nothing can move it. Nothing is lost: the work waits where it is, and the live app keeps the version it has.`
  }
] as const;

/** A wait of LASTING_WAITS, said on the Autonomy page; once the same wait has lasted its `after`, a person is told once. */
function waitTold(projectId: string, record: MainMoveRecord, lasting: (typeof LASTING_WAITS)[number], now: number): MainMoveResult {
  const result = finish(projectId, record, { state: "waiting", reason: lasting.reason }, now);
  const saved = readMainMoveRecord(projectId);
  const since = saved.waitingSince ? Date.parse(saved.waitingSince) : Number.NaN;
  if (Number.isFinite(since) && now - since >= lasting.after && saved.longWaitTold !== saved.waitingSince) {
    logger.warn("the move of the default branch has waited long", { projectId, reason: lasting.reason });
    createAttentionItem({ projectId, severity: "warning", title: lasting.title, detail: lasting.detail, recommendation: ASK_CODE_PERSON, link: `/projects/${projectId}/autonomy`, key: lasting.key });
    saveRecord(projectId, { ...saved, longWaitTold: saved.waitingSince });
  }
  return result;
}
const ANSWER_QUESTION = "Answer the open question on the Dashboard; the app tries again within the hour after that.";

/**
 * Only for what a person can do something about or should know: a change the app did not make, an open question only a
 * person answers, GitHub refusing the push. Waiting for tests on GitHub, or for GitHub to answer, is said on the
 * Autonomy page only.
 */
function refuse(projectId: string, record: MainMoveRecord, reason: string, now: number, defaultBranch: string, todo: string = ASK_CODE_PERSON): MainMoveResult {
  logger.warn("default branch not moved", { projectId, reason });
  createAttentionItem({
    projectId,
    severity: "warning",
    title: "Finished work did not go to the main branch",
    detail: `The app puts finished work on the main branch (${defaultBranch}) by itself, about once an hour, once it passed its checks and the tests on GitHub; the live app is updated from there. This time it stopped, because ${reason}. The live app keeps the version it has, and no work is lost.`,
    recommendation: `${todo} To stop the app from doing this by itself, set "Merging into main" to "Ask me" on the Autonomy page.`,
    link: `/projects/${projectId}/autonomy`,
    key: "main-move/refused"
  });
  recordAutopilotEvent({ projectId, ruleId: "merge_to_default_branch", kind: "blocked", summary: "Finished work did not go to the main branch", outcome: reason });
  return finish(projectId, record, { state: "refused", reason }, now);
}

/**
 * git's own words (never a `remote:` line, which is the server's text) for an answer of GitHub that refuses the app's
 * rights or does not show it the repository: 401 (git then asks for a user name, which it may not), 403, 404. Such an
 * answer does not change by itself. Git 2.47.3 (the app's image) and 2.56.1 print these words alike (tried against a
 * local server on 2026-12-28; GitHub itself was not asked).
 */
const GITHUB_REFUSES_ACCESS = [
  /^fatal: unable to access '[^'\n]*': The requested URL returned error: (?:401|403|404)$/m,
  /^fatal: could not read Username for '[^'\n]*': terminal prompts disabled$/m,
  /^fatal: Authentication failed for '[^'\n]*'$/m,
  /^fatal: repository '[^'\n]*' not found$/m
];
/**
 * GitHub out of reach: no HTTP answer at all (no address, no connection, a timeout, TLS), or GitHub's own trouble (5xx,
 * too many requests). Any other HTTP answer is not a wait.
 */
const NETWORK_TROUBLE = [
  /^fatal: unable to access '[^'\n]*': (?!The requested URL returned error: )/m,
  /^fatal: unable to access '[^'\n]*': The requested URL returned error: (?:5\d\d|429)$/m,
  /could not resolve host|failed to connect|connection (?:refused|reset|timed out)|operation timed out|temporary failure in name resolution|network is unreachable|early eof/i
];
/** Only git's own lines: what GitHub sent back (`remote:`) never decides. */
const gitsOwn = (description: string) => description.split("\n").filter((line) => !/^remote:/.test(line)).join("\n");
const refusesAccess = (description: string) => GITHUB_REFUSES_ACCESS.some((pattern) => pattern.test(gitsOwn(description)));
const outOfReach = (description: string) => NETWORK_TROUBLE.some((pattern) => pattern.test(gitsOwn(description)));
const GITHUB_UNREACHABLE = "GitHub could not be reached; the app tries again within the hour";
/** What a person can do when GitHub refuses the app's rights. */
export const CHECK_GITHUB_CONNECTION = "Somebody has to look at the project's GitHub connection: ask the person who connected the project to GitHub to check that the app may still use it. Until then, finished work stays where it is.";

/**
 * Why a push of the default branch did not happen, in true words: the app's own last checks before the push
 * (`fastForwardDefault`, lib/git-network.ts, whose refusals start with "Refusing to move"), GitHub out of reach (no
 * answer, or its own trouble), GitHub refusing the app's rights (`GITHUB_REFUSES_ACCESS`, told at once with what to do),
 * or GitHub refusing the change. A branch that moved meanwhile, or GitHub out of reach, is a wait, tried again within the
 * hour without a notice until it has lasted a day (`waitOnGitHub`); anything else is a refusal the person is told about. A main branch
 * that moved to where the work is no plain step forward from it is refused at the next attempt (`inspectFailure`).
 */
export function pushFailure(description: string): { state: "waiting" | "refused"; reason: string; todo?: string } {
  if (/^Refusing to move [^:]*: it moved on GitHub since it was checked\./.test(description)) {
    return { state: "waiting", reason: "the main branch changed on GitHub while the app was checking it; the app looks again within the hour" };
  }
  if (/^Refusing to move [^:]*: it would change files under \.github or CODEOWNERS/.test(description)) {
    return { state: "refused", reason: "the newest finished work changes the project's settings on GitHub (the files that decide its checks and reviewers), which the app never puts on the main branch by itself" };
  }
  if (/^Refusing to move /.test(description)) {
    return { state: "refused", reason: "the app's own last check before sending the change found that it was not a plain step forward from the main branch, so it sent nothing" };
  }
  if (refusesAccess(description)) {
    return { state: "refused", reason: "GitHub does not let the app write to the project: it refused the app's rights, or does not show it the project at all, and that does not change by itself", todo: CHECK_GITHUB_CONNECTION };
  }
  if (outOfReach(description)) {
    return { state: "waiting", reason: GITHUB_UNREACHABLE };
  }
  return { state: "refused", reason: "GitHub did not accept the change" };
}

/**
 * Why GitHub's branches could not be compared (`inspectMainMove`, whose refusal of a main branch off rf/integration's
 * first-parent line says "is not on the first-parent history"): such a main branch never becomes a plain step back from
 * the finished work by itself, so a person is told at once, as when GitHub refuses the app's rights to read
 * (`GITHUB_REFUSES_ACCESS`); anything else is a wait, in words that stay the same while it lasts (the details go to the
 * log).
 */
export function inspectFailure(description: string): { state: "waiting" | "refused"; reason: string; todo?: string } {
  if (refusesAccess(description)) {
    return { state: "refused", reason: "GitHub does not let the app read the project: it refused the app's rights, or does not show it the project at all, and that does not change by itself", todo: CHECK_GITHUB_CONNECTION };
  }
  if (/ is not on the first-parent history of /.test(description)) {
    return { state: "refused", reason: "the main branch on GitHub was changed outside the app, so the finished work is no plain step forward from it any more, and the app never overwrites the main branch" };
  }
  return { state: "waiting", reason: outOfReach(description) ? GITHUB_UNREACHABLE : `${GITHUB_UNREADABLE_REASON}; the app tries again within the hour` };
}

/**
 * A wait on GitHub, said on the Autonomy page and in the move's record. When the same wait has lasted a day, a person is
 * told once in plain words: what waits, that nothing is lost, and what to do.
 */
function waitOnGitHub(projectId: string, record: MainMoveRecord, reason: string, now: number, defaultBranch: string): MainMoveResult {
  const result = finish(projectId, record, { state: "waiting", reason }, now, true);
  const saved = readMainMoveRecord(projectId);
  const since = saved.waitingSince ? Date.parse(saved.waitingSince) : Number.NaN;
  if (Number.isFinite(since) && now - since >= LONG_WAIT_MS && saved.longWaitTold !== saved.waitingSince) {
    logger.warn("the move of the default branch has waited a day", { projectId, reason });
    createAttentionItem({
      projectId,
      severity: "warning",
      title: "Finished work has waited a day to go to the main branch",
      detail: `The app puts finished work on the main branch (${defaultBranch}) by itself, about once an hour; the live app is updated from there. For a day now it could not, because ${reason.replace(/; the app (?:tries|looks) again within the hour$/, "")}. Nothing is lost: the work waits where it is, the live app keeps the version it has, and the app keeps trying every hour, so the work goes to the main branch by itself once this clears.`,
      recommendation: "Nothing to do for you now. If this notice is still open tomorrow, tell the person who looks after the factory's server, since GitHub may be out of reach from it.",
      link: `/projects/${projectId}/autonomy`,
      key: "main-move/waiting-long"
    });
    saveRecord(projectId, { ...saved, longWaitTold: saved.waitingSince });
  }
  return result;
}

/** One move of a project's main, as one run of the door: what the door read from git lives no longer than the move. */
export function moveMainIfReady(projectId: string, deps: MainMoveDeps = {}): Promise<MainMoveResult> {
  return withDoorSeries(() => moveIn(projectId, deps));
}

async function moveIn(projectId: string, deps: MainMoveDeps): Promise<MainMoveResult> {
  const now = (deps.now ?? Date.now)();
  if (loadPolicy(projectId).rules.mergeToDefaultBranch !== "auto") {
    return { state: "skipped", reason: "the Merging into main rule asks a person" };
  }
  const record = readMainMoveRecord(projectId);
  const last = record.lastAttemptAt ? Date.parse(record.lastAttemptAt) : Number.NaN;
  if (Number.isFinite(last) && now < last) {
    // The clock went back: start the hour again from now instead of waiting for the old time or trying at once.
    saveRecord(projectId, { ...record, lastAttemptAt: new Date(now).toISOString() });
    return { state: "skipped", reason: "the clock went back" };
  }
  if (Number.isFinite(last) && now - last < MAIN_MOVE_INTERVAL_MS) {
    return { state: "skipped", reason: "tried less than an hour ago" };
  }
  const attempt: MainMoveRecord = { ...record, lastAttemptAt: new Date(now).toISOString() };
  saveRecord(projectId, attempt);

  const parent = getParentRepositoryByProjectId(projectId);
  const actor = autopilotActorUserId(projectId);
  const authorization = parent && actor ? getGithubAuthorization(actor, parent.githubOrg) : undefined;
  if (!parent || !authorization) {
    return finish(projectId, attempt, { state: "waiting", reason: NO_GITHUB_CONNECTION_REASON }, now);
  }
  const repository = `${parent.githubOrg}/${parent.githubRepoName}`;
  const git = { projectId, githubOrg: parent.githubOrg, githubRepoName: parent.githubRepoName, defaultBranch: parent.defaultBranch, accessToken: authorization.accessToken, mode: deps.mode };

  const inspected = (deps.inspect ?? inspectMainMove)({ ...git, source: INTEGRATION_BRANCH });
  if (!inspected.ok) {
    logger.warn("GitHub's branches could not be compared", { projectId, error: inspected.errorDescription ?? inspected.error });
    const why = inspectFailure(inspected.errorDescription ?? "");
    if (why.state === "waiting") return waitOnGitHub(projectId, attempt, why.reason, now, parent.defaultBranch);
    return refuse(projectId, attempt, why.reason, now, parent.defaultBranch, why.todo);
  }
  const { defaultTip, chain } = inspected.value;
  if (!chain.length) {
    return finish(projectId, attempt, { state: "waiting", reason: NOTHING_NEW_REASON }, now);
  }

  // The door to main: up to the newest commit it allows, and a few after it (`MAX_WHOLE_TRIES`), each commit whose CI
  // passed is asked about again, since what it allows for a later commit need not hold for an earlier one. A refusal, a failure or no
  // answer moves nothing; the owner is asked about what waits by the door's own daily question.
  const door = deps.door ?? realDoor(deps.mode);
  let newest: MainDoorVerdict | undefined;
  try {
    newest = await door.newest(projectId, defaultTip);
  } catch (error) {
    logger.error("the door to main failed", { projectId, error: serializeError(error) });
    noteDoorUnavailable(projectId, "newestForMain threw");
    return finish(projectId, attempt, { state: "waiting", reason: "the app could not check whether the waiting work needs your answer first" }, now);
  }
  // Up to the newest commit the door allows; the project's checkout can be ahead of GitHub: then every commit GitHub has.
  // Past that commit, a few whose tests passed are asked about too (`MAX_WHOLE_TRIES`): only the whole way from main can
  // let one of them go.
  const found = newest ? chain.indexOf(newest.commit) : -1;
  const bound = newest ? (found === -1 ? chain.length - 1 : found) : -1;
  const candidates = chain;
  let target: string | undefined;
  let held: MainDoorVerdict | undefined;
  let lookups = 0;
  let wholeTries = 0;
  let passed = false;
  const readRuns = deps.runs ?? fetchGithubWorkflowRuns;
  const ask = { accessToken: authorization.accessToken, owner: parent.githubOrg, name: parent.githubRepoName, event: "push" as const, limit: CI_LISTED };
  // One request for the newest push runs of the branch: the app pushes once per merge run, so CI ran on some commits only.
  const listed = candidates.length ? await readRuns({ ...ask, branch: INTEGRATION_BRANCH }) : { ok: true as const, runs: [] };
  if (!listed.ok) return waitOnGitHub(projectId, attempt, "GitHub's CI results could not be read; the app tries again within the hour", now, parent.defaultBranch);
  const never = new Set((attempt.ciNever ?? []).filter((commit) => chain.includes(commit)));
  for (const [index, commit] of [...candidates.entries()].reverse()) {
    const beyond = index > bound;
    if (beyond && wholeTries >= MAX_WHOLE_TRIES) continue;
    let state = ciRunsOf(listed.runs, commit, repository).length ? ciStateOf(listed.runs, commit, repository) : undefined;
    // Not in that list: looked up by itself, a few each attempt, and not again once it failed or never ran (CI never
    // runs later on a commit that was not the branch's tip when it was pushed). The tip may only not have started yet.
    if (!state) {
      if (beyond || never.has(commit) || lookups >= MAX_CI_LOOKUPS) continue;
      lookups += 1;
      const own = await readRuns({ ...ask, headSha: commit });
      if (!own.ok) return waitOnGitHub(projectId, attempt, "GitHub's CI results could not be read; the app tries again within the hour", now, parent.defaultBranch);
      state = ciStateOf(own.runs, commit, repository);
      if (state === "failed" || (!ciRunsOf(own.runs, commit, repository).length && commit !== chain.at(-1))) never.add(commit);
    }
    if (state !== "success") continue;
    passed = true;
    if (beyond) wholeTries += 1;
    let verdict: MainDoorVerdict;
    try {
      verdict = await door.check({ projectId, commit, main: defaultTip });
    } catch (error) {
      logger.error("the door to main failed", { projectId, error: serializeError(error) });
      noteDoorUnavailable(projectId, "mayGoToMain threw");
      return finish(projectId, attempt, { state: "waiting", reason: "the app could not check whether the waiting work needs your answer first" }, now);
    }
    if (!verdict.allowed || verdict.commit !== commit) {
      held ??= verdict;
      continue;
    }
    target = commit;
    break;
  }
  attempt.ciNever = [...never].slice(-MAX_CI_NEVER_KEPT);
  if (!target) {
    // What holds the newest work. The owner's answer to the door's daily question can clear a must-ask matter; anything
    // else the door holds (a step the app did not make, a history it cannot read) no answer in the app clears, and nothing
    // after it ever goes, so a person should know. Waiting for the tests on GitHub is no news for anyone.
    const tip = chain.at(-1)!;
    let tipVerdict = [newest, held].find((verdict) => verdict?.commit === tip);
    if (!tipVerdict) {
      try {
        tipVerdict = await door.check({ projectId, commit: tip, main: defaultTip });
      } catch (error) {
        logger.error("the door to main failed", { projectId, error: serializeError(error) });
        noteDoorUnavailable(projectId, "mayGoToMain threw");
        return finish(projectId, attempt, { state: "waiting", reason: "the app could not check whether the waiting work needs your answer first" }, now);
      }
    }
    // Work a person said no to, which the app is taking out (an undo filed, which the app makes or asks the person about
    // in a question of its own), or work still asked about or reviewed: no change the app did not make, and no notice
    // here (decision 0066, "One rule for every no"). Refused work nothing is under way for any more waits for the
    // operator, and the usual notice says so.
    if (!tipVerdict.allowed && tipVerdict.open.length === 0 && tipVerdict.reasons.length && tipVerdict.reasons.every((reason) => reason === HOLDS_REFUSED || reason === HOLDS_WAITING)) {
      const refused = tipVerdict.reasons.includes(HOLDS_REFUSED);
      if (refused && !(door.refusalOpen?.(projectId, tip) ?? true)) {
        logger.warn("the door to main holds work a person said no to, and nothing takes it out any more", { projectId, commit: tip });
        return refuse(projectId, attempt, NOTHING_TAKES_IT_OUT_REASON, now, parent.defaultBranch);
      }
      return finish(projectId, attempt, { state: "waiting", reason: refused ? "the newest finished work holds work a person said no to, which is being taken out or waits for a person's answer about it" : "the newest finished work holds work that is still asked about or reviewed" }, now);
    }
    // Only what the app could not read or judge now: it tries again, and nothing says that work after it never goes.
    if (!tipVerdict.allowed && tipVerdict.open.length === 0 && tipVerdict.reasons.length && tipVerdict.reasons.every((reason) => reason === UNREAD_CHANGE || reason === COULD_NOT_JUDGE)) {
      logger.warn("the door to main could not read or judge the newest work", { projectId, commit: tip, reasons: tipVerdict.reasons });
      return waitTold(projectId, attempt, LASTING_WAITS[0], now);
    }
    if (!tipVerdict.allowed && tipVerdict.open.length === 0) {
      logger.warn("the door to main holds work that no answer clears", { projectId, commit: tip, reasons: tipVerdict.reasons });
      return refuse(projectId, attempt, noAnswerClears(tipVerdict.reasons), now, parent.defaultBranch);
    }
    // Where everything that holds the newest work is what a person said no to in the day's question and an undo is under
    // way for, the person answered: it waits for that undo, and no notice says that no question asks (the last look at
    // 68f567bb). Where an undo covers only some of it, or gave up, the rest is said as below.
    if (!tipVerdict.allowed && tipVerdict.open.length && tipVerdict.reasons.every((reason) => reason.startsWith(WAITS_FOR_YES))) {
      const undoing = effectsBeingUndone(projectId);
      if (tipVerdict.open.every(({ fingerprint }) => undoing.has(fingerprint))) return finish(projectId, attempt, { state: "waiting", reason: UNDO_UNDER_WAY_REASON }, now);
    }
    // Where the door waits for a yes and none of its questions is open, no answer can come: said so, and told after a day.
    if (!tipVerdict.allowed && !listAttentionItems({ projectIds: [projectId], status: "open" }).some((item) => doorsOwnQuestion(item) === true)) {
      logger.warn("the door to main waits for a yes that no open question asks", { projectId, commit: tip, effects: tipVerdict.open.length });
      return waitTold(projectId, attempt, LASTING_WAITS[1], now);
    }
    if (!tipVerdict.allowed || !newest) {
      // Named, also where it comes many steps before the newest work: what holds the first part that may not go, unless
      // it is out again at the newest work (`mayGoToMain`).
      const asked = [...new Set((tipVerdict.allowed ? [] : tipVerdict.open).map(({ what }) => redactText(what).replace(/\.$/, "")))];
      const named = asked.length ? ` (what it asks: ${asked.slice(0, 3).join("; ")}${asked.length > 3 ? `; and ${asked.length - 3} more` : ""})` : "";
      return finish(projectId, attempt, { state: "waiting", reason: `the waiting work needs your answer to the daily question about it first${named}` }, now);
    }
    // A commit whose tests passed is held for what the newest work no longer holds (taken out again by later work, or
    // answered for it): main goes on once the tests pass for a version after that.
    if (held && !held.allowed) {
      return finish(projectId, attempt, { state: "waiting", reason: "an older version whose tests passed may not go yet, but the newest work may, since later work took out again what held it or an answer covers it, so the main branch waits until the tests on GitHub pass for a newer version" }, now);
    }
    if (!passed) {
      return finish(projectId, attempt, { state: "waiting", reason: "none of the finished work waiting for the main branch has passed the tests on GitHub yet, among the results the app could read" }, now);
    }
    return finish(projectId, attempt, { state: "waiting", reason: "the tests on GitHub have not passed yet for the newest work" }, now);
  }

  const moving = chain.slice(0, chain.indexOf(target) + 1);
  const merges = sessionsByMerge(projectId);
  const sessionIds = [...new Set(moving.map((commit) => merges.get(commit)).filter((id): id is string => Boolean(id)))];
  let findings: MainMoveFinding[];
  try {
    findings = (deps.guards ?? MAIN_MOVE_GUARDS).flatMap((guard) => guard({ projectId, from: defaultTip, to: target, chain: moving, sessionIds }));
  } catch (error) {
    logger.error("a must-ask guard failed", { projectId, error: serializeError(error) });
    findings = [{ guard: "guard_failed", reason: "the app could not check the open questions that only a person decides" }];
  }
  if (findings.length) {
    return refuse(projectId, attempt, findings.map((finding) => finding.reason).join("; "), now, parent.defaultBranch, findings.every((finding) => finding.guard === "open_must_ask_question") ? ANSWER_QUESTION : ASK_CODE_PERSON);
  }

  saveRecord(projectId, { ...attempt, phase: "pushing", from: defaultTip, to: target, at: new Date(now).toISOString() });
  const pushed = (deps.push ?? fastForwardMain)({ ...git, source: INTEGRATION_BRANCH, target, expectedTip: defaultTip });
  if (!pushed.ok) {
    logger.warn("the push of the default branch was refused", { projectId, error: pushed.errorDescription ?? pushed.error });
    const why = pushFailure(pushed.errorDescription ?? "");
    if (why.state === "waiting") return waitOnGitHub(projectId, { ...attempt }, why.reason, now, parent.defaultBranch);
    return refuse(projectId, { ...attempt }, why.reason, now, parent.defaultBranch, why.todo);
  }
  logger.info("default branch moved", { projectId, from: defaultTip, to: target, sessions: sessionIds.length });
  recordAutopilotEvent({
    projectId,
    ruleId: "merge_to_default_branch",
    kind: "automatic",
    summary: "Finished work went to the main branch",
    outcome: `${sessionIds.length ? `Work of ${sessionIds.length} session${sessionIds.length === 1 ? "" : "s"} (${sessionIds.join(", ")})` : "Finished work"}; it passed the app's checks, the tests on GitHub and the check for questions only you decide. The live app is updated from the main branch.`,
    refs: { commit: target }
  });
  // What the move's notices said is over once finished work went to the main branch: nobody needs to act on them now.
  for (const item of listAttentionItems({ projectIds: [projectId], status: "open" })) {
    if (item.key === "main-move/refused" || item.key === "main-move/door-unavailable" || item.key === "main-move/waiting-long" || LASTING_WAITS.some(({ key }) => key === item.key)) noteOver(item.id, "Finished work went to the main branch again.", new Date(now), true);
  }
  return finish(projectId, attempt, { state: "moved", from: defaultTip, to: target }, now);
}

/** The scheduler's job: every project whose rule is Automatically, one after another. */
export async function runMainMoves(deps: MainMoveDeps = {}): Promise<string> {
  const results: string[] = [];
  for (const project of listAllProjects()) {
    try {
      const result = await moveMainIfReady(project.id, deps);
      if (result.state !== "skipped") results.push(`${project.id}: ${result.state}`);
    } catch (error) {
      logger.error("moving the default branch failed", { projectId: project.id, error: serializeError(error) });
      results.push(`${project.id}: failed`);
    }
  }
  return results.join("; ") || "nothing to move";
}

/** The reason a try records when rf/integration holds nothing that main lacks: nothing waits (the Dashboard says nothing). */
export const NOTHING_NEW_REASON = `${INTEGRATION_BRANCH} holds nothing new`;

/** The door's reason for a step on the line that is no merge, revert or records commit the app made (`judgeLine`, lib/must-ask/main-door.ts). */
const STRANGE_STEP = /^(A step|\d+ steps) since main (is|are) not a merge, revert or records commit the app recorded/;

/**
 * Why the door holds the newest work where no answer in the app clears it, in plain words and true for each of its
 * reasons (`judgeMove`, `judgeLine`, `historyRewrites`, lib/must-ask/main-door.ts): a step the app did not make only where
 * the door found one (the last look at 68f567bb).
 */
function noAnswerClears(reasons: readonly string[]): string {
  if (reasons.some((reason) => STRANGE_STEP.test(reason))) return "the shared branch of finished work holds a change that the app did not make itself, so nothing after that change goes to the main branch";
  if (reasons.some((reason) => reason.startsWith("The project's checkout"))) return "the app's copy of the project takes part of its history from somewhere else, or could not be checked for that, so the app cannot tell what it would put on the main branch";
  return "the main branch on GitHub and the app's copy of the finished work do not fit together as the app expects, so it cannot add the finished work to the main branch by itself";
}

/** The reason a try records when all that holds the newest work is a change a person said no to whose undo is under way. */
export const UNDO_UNDER_WAY_REASON = "a change a person said no to is being taken out; the waiting work goes on once it is out";

/** The reason a try records when refused work holds main back and nothing takes it out any more (`refusalWorkOpen`): the operator has to. */
export const NOTHING_TAKES_IT_OUT_REASON =
  "the shared branch of finished work holds work a person said no to, and nothing is under way to take it out, so the operator has to take it out before anything after it goes to the main branch";

/**
 * The reasons a try records before it looks at anything: no GitHub connection, or GitHub could not be read (`inspectFailure`;
 * a reason that starts with it, the Dashboard says the app could not check, lib/dashboard/now-facts.ts).
 */
export const NO_GITHUB_CONNECTION_REASON = "no GitHub connection for the project's organisation";
export const GITHUB_UNREADABLE_REASON = "GitHub could not be read";
