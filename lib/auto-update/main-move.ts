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
import { HOLDS_REFUSED, HOLDS_WAITING, mayGoToMain, newestForMain, refusalWorkOpen } from "@/lib/must-ask/main-door";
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
/** Commits of rf/integration whose CI is looked up per attempt, newest first. */
const MAX_CI_LOOKUPS = 5;
const MAX_MOVES_KEPT = 20;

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
  /** Whether taking out work a person said no to is still under way (`refusalWorkOpen`); absent: taken as under way. */
  refusalOpen?: (projectId: string) => boolean;
}

function realDoor(mode?: GitRuntimeMode): MainMoveDoor {
  return { newest: (projectId, main) => newestForMain(projectId, main, { mode }), check: (input) => mayGoToMain(input, { mode }), refusalOpen: refusalWorkOpen };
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

/** Every push run of the CI workflow on rf/integration of this repository on exactly `commit`, newest attempt. */
export function ciStateOf(runs: readonly GithubWorkflowRunSummary[], commit: string, repository: string): CiState {
  const mine = runs.filter(
    (run) => run.path === CI_WORKFLOW && run.headSha === commit && run.event === "push" && run.branch === INTEGRATION_BRANCH && run.headRepository.toLowerCase() === repository.toLowerCase()
  );
  const done = mine.filter((run) => run.status === "completed");
  if (done.some((run) => run.conclusion !== "success")) return "failed";
  if (!done.length || done.length < mine.length) return "pending";
  return "success";
}

function finish(projectId: string, record: MainMoveRecord, result: MainMoveResult, now: number): MainMoveResult {
  const at = new Date(now).toISOString();
  if (result.state === "moved") {
    const moves = [...(record.moves ?? []), { from: result.from, to: result.to, at }].slice(-MAX_MOVES_KEPT);
    saveRecord(projectId, { ...record, phase: "moved", from: result.from, to: result.to, reason: undefined, at, moves });
  } else if (result.state !== "skipped") {
    saveRecord(projectId, { ...record, phase: result.state, reason: result.reason, at });
  } else {
    saveRecord(projectId, record);
  }
  return result;
}

/** What a person can do about a refusal. */
const ASK_CODE_PERSON = "Tell the person who looks after the factory's code about this notice; until it is sorted out, finished work stays where it is.";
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
 * Why a push of the default branch did not happen, in true words: the app's own last checks before the push
 * (`fastForwardDefault`, lib/git-network.ts, whose refusals start with "Refusing to move"), GitHub out of reach, or GitHub
 * itself refusing. A branch that moved meanwhile, or GitHub out of reach, is a wait, tried again within the hour without
 * a notice; anything else is a refusal the person is told about.
 */
export function pushFailure(description: string): { state: "waiting" | "refused"; reason: string } {
  if (/^Refusing to move [^:]*: it moved on GitHub since it was checked\./.test(description)) {
    return { state: "waiting", reason: "the main branch changed on GitHub while the app was checking it; the app looks again within the hour" };
  }
  if (/^Refusing to move [^:]*: it would change files under \.github or CODEOWNERS/.test(description)) {
    return { state: "refused", reason: "the newest finished work changes the project's settings on GitHub (the files that decide its checks and reviewers), which the app never puts on the main branch by itself" };
  }
  if (/^Refusing to move /.test(description)) {
    return { state: "refused", reason: "the app's own last check before sending the change found that it was not a plain step forward from the main branch, so it sent nothing" };
  }
  if (/could not resolve host|unable to access|failed to connect|connection (?:refused|reset|timed out)|operation timed out|temporary failure in name resolution|network is unreachable|early eof/i.test(description)) {
    return { state: "waiting", reason: "GitHub could not be reached; the app tries again within the hour" };
  }
  return { state: "refused", reason: "GitHub did not accept the change" };
}

export async function moveMainIfReady(projectId: string, deps: MainMoveDeps = {}): Promise<MainMoveResult> {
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
    return finish(projectId, attempt, { state: "waiting", reason: "no GitHub connection for the project's organisation" }, now);
  }
  const repository = `${parent.githubOrg}/${parent.githubRepoName}`;
  const git = { projectId, githubOrg: parent.githubOrg, githubRepoName: parent.githubRepoName, defaultBranch: parent.defaultBranch, accessToken: authorization.accessToken, mode: deps.mode };

  const inspected = (deps.inspect ?? inspectMainMove)({ ...git, source: INTEGRATION_BRANCH });
  if (!inspected.ok) {
    return finish(projectId, attempt, { state: "waiting", reason: `GitHub could not be read: ${inspected.errorDescription ?? inspected.error}` }, now);
  }
  const { defaultTip, chain } = inspected.value;
  if (!chain.length) {
    return finish(projectId, attempt, { state: "waiting", reason: `${INTEGRATION_BRANCH} holds nothing new` }, now);
  }

  // The door to main: nothing after the newest commit it allows is looked at, and each commit is asked about again
  // before its CI is looked up, since what it allows for a later commit need not hold for an earlier one. A refusal,
  // a failure or no answer moves nothing; the owner is asked about what waits by the door's own daily question.
  const door = deps.door ?? realDoor(deps.mode);
  let newest: MainDoorVerdict | undefined;
  try {
    newest = await door.newest(projectId, defaultTip);
  } catch (error) {
    logger.error("the door to main failed", { projectId, error: serializeError(error) });
    noteDoorUnavailable(projectId, "newestForMain threw");
    return finish(projectId, attempt, { state: "waiting", reason: "the app could not check whether the waiting work needs your answer first" }, now);
  }
  // The project's checkout can be ahead of GitHub: then every commit GitHub has is a candidate, each asked about below.
  const bound = newest ? chain.indexOf(newest.commit) : -1;
  const candidates = newest && bound !== -1 ? chain.slice(0, bound + 1) : newest ? chain : [];
  let target: string | undefined;
  let held: MainDoorVerdict | undefined;
  let lookups = 0;
  for (const commit of [...candidates].reverse()) {
    if (lookups >= MAX_CI_LOOKUPS) break;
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
    lookups += 1;
    const runs = await (deps.runs ?? fetchGithubWorkflowRuns)({ accessToken: authorization.accessToken, owner: parent.githubOrg, name: parent.githubRepoName, headSha: commit, event: "push", limit: 100 });
    if (!runs.ok) {
      return finish(projectId, attempt, { state: "waiting", reason: "GitHub's CI results could not be read" }, now);
    }
    if (ciStateOf(runs.runs, commit, repository) === "success") {
      target = commit;
      break;
    }
  }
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
    // Work a person said no to, which the app is taking out (an undo filed, agents at it, or a person asked about an
    // agent's take-out), or work still asked about or reviewed: no change the app did not make, nothing for a person to
    // do, and no notice (decision 0066, "One rule for every no"). Refused work nothing is under way for any more waits for
    // the operator, and the usual notice says so.
    if (!tipVerdict.allowed && tipVerdict.open.length === 0 && tipVerdict.reasons.length && tipVerdict.reasons.every((reason) => reason === HOLDS_REFUSED || reason === HOLDS_WAITING)) {
      const refused = tipVerdict.reasons.includes(HOLDS_REFUSED);
      if (refused && !(door.refusalOpen?.(projectId) ?? true)) {
        logger.warn("the door to main holds work a person said no to, and nothing takes it out any more", { projectId, commit: tip });
        return refuse(projectId, attempt, "the shared branch of finished work holds work a person said no to, and neither the app nor an agent could take it out, so the operator has to take it out before anything after it goes to the main branch", now, parent.defaultBranch);
      }
      return finish(projectId, attempt, { state: "waiting", reason: refused ? "the newest finished work holds work a person said no to, which the app is taking out" : "the newest finished work holds work that is still asked about or reviewed" }, now);
    }
    if (!tipVerdict.allowed && tipVerdict.open.length === 0) {
      logger.warn("the door to main holds work that no answer clears", { projectId, commit: tip, reasons: tipVerdict.reasons });
      return refuse(projectId, attempt, "the shared branch of finished work holds a change that the app did not make itself, or that it could not read, so nothing after that change goes to the main branch", now, parent.defaultBranch);
    }
    if (!tipVerdict.allowed || !newest) {
      return finish(projectId, attempt, { state: "waiting", reason: "the waiting work needs your answer to the daily question about it first" }, now);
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
    if (why.state === "waiting") return finish(projectId, { ...attempt }, why, now);
    return refuse(projectId, { ...attempt }, why.reason, now, parent.defaultBranch);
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
    if (item.key === "main-move/refused" || item.key === "main-move/door-unavailable") noteOver(item.id, "Finished work went to the main branch again.", new Date(now), true);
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
