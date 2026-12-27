/**
 * The app moves the default branch itself (docs/decisions/0061-unattended-updates.md). At most once an hour, and only
 * while the project's "Merging into main" rule is Automatically, it fast-forwards GitHub's default branch, never forced,
 * to the newest commit of rf/integration that:
 * - lies on rf/integration's first-parent line after the default branch's tip, with every step of that line up to it
 *   a merge the app recorded (`integrationState.mergedCommit`: it passed the app's checks before the branch moved) or
 *   a commit the operator recorded (`recordOperatorCommit`),
 * - passed GitHub CI on exactly that commit (every push run of the CI workflow on rf/integration, newest attempt),
 * - has no finding of a must-ask guard (`MAIN_MOVE_GUARDS`) against it,
 * - and the door to main allows (lib/must-ask/main-door.ts, decision 0062): `newestForMain` bounds the commits looked at,
 *   and `mayGoToMain` is asked again about exactly the commit that goes, from the tip read from GitHub just before. A
 *   door that refuses, fails or cannot answer moves nothing.
 * The push uses the GitHub access the app already pushes rf/integration with, and refuses protected-file changes
 * (lib/git-network.ts `fastForwardDefaultBranchOnGitHub`).
 */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { autopilotActorUserId, loadPolicy } from "@/lib/autonomy/policy-store";
import { mustAskReason } from "@/lib/delegate/must-ask";
import { mayGoToMain, newestForMain } from "@/lib/must-ask/main-door";
import type { MainDoorVerdict } from "@/lib/must-ask/main-door";
import { fetchGithubWorkflowRuns } from "@/lib/github";
import type { GithubWorkflowRunSummary } from "@/lib/github";
import type { DefaultBranchMove } from "@/lib/git-network";
import { fastForwardMain, inspectMainMove } from "@/lib/git-runtime";
import type { GitRuntimeMode, RuntimeFailure, RuntimeResult } from "@/lib/git-runtime";
import { INTEGRATION_BRANCH, isCommitId } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  createAttentionItem,
  getGithubAuthorization,
  getParentRepositoryByProjectId,
  listAllProjects,
  listAttentionItems,
  listSessionsForProject,
  mainMoveKey,
  mainMoveRecordedKey,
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
const MAX_RECORDED = 200;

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

export interface OperatorCommit {
  commit: string;
  at: string;
  note: string;
}

export interface MainMoveGuardInput {
  projectId: string;
  from: string;
  to: string;
  /** The first-parent commits from `from` (exclusive) to `to`, oldest first. */
  chain: readonly string[];
  /** Sessions whose recorded merges are in `chain`. */
  sessionIds: readonly string[];
}
export interface MainMoveFinding {
  guard: string;
  reason: string;
}
export type MainMoveGuard = (input: MainMoveGuardInput) => MainMoveFinding[];

/**
 * Any open question to a person in the project that the must-ask filter marks stands against the move, whatever work it
 * names: a question can be about the move's work without naming its session or commit (a task, a plan, a feature).
 */
export const openMustAskQuestions: MainMoveGuard = ({ projectId }) =>
  listAttentionItems({ projectIds: [projectId], status: "open" })
    .filter((item) => item.kind === "decision")
    .filter((item) => mustAskReason({ texts: [item.detail, item.recommendation ?? ""], titles: [item.title] }) !== undefined)
    .map((item) => ({ guard: "open_must_ask_question", reason: `the question "${item.title.slice(0, 120)}" is still open, and only a person can answer it (it is on the Dashboard)` }));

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
}

function realDoor(mode?: GitRuntimeMode): MainMoveDoor {
  return { newest: (projectId, main) => newestForMain(projectId, main, { mode }), check: (input) => mayGoToMain(input, { mode }) };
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

export function listOperatorCommits(projectId: string): OperatorCommit[] {
  try {
    const parsed = JSON.parse(readMetadataValue(mainMoveRecordedKey(projectId)) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is OperatorCommit => Boolean(entry) && isCommitId((entry as OperatorCommit).commit)) : [];
  } catch {
    return [];
  }
}

/**
 * The operator records a commit of its own on rf/integration (for example a fix it committed by hand), so that the app
 * may move the default branch over it. Run by a person on the server: scripts/record-main-commit.mjs.
 */
export function recordOperatorCommit(projectId: string, commit: string, note: string): OperatorCommit {
  if (!isCommitId(commit) || commit.length !== 40) {
    throw new Error("Give the full 40-character commit id.");
  }
  const entry: OperatorCommit = { commit, at: new Date().toISOString(), note: note.replace(/\s+/g, " ").trim().slice(0, 200) };
  const kept = listOperatorCommits(projectId).filter((existing) => existing.commit !== commit);
  writeMetadataValue(mainMoveRecordedKey(projectId), JSON.stringify([...kept, entry].slice(-MAX_RECORDED)));
  logger.info("operator recorded a commit for the default branch", { projectId, commit });
  return entry;
}

/** Recorded merges of the project's sessions, by commit. */
function recordedMerges(projectId: string): Map<string, string> {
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

function refuse(projectId: string, record: MainMoveRecord, reason: string, now: number, defaultBranch: string): MainMoveResult {
  logger.warn("default branch not moved", { projectId, reason });
  createAttentionItem({
    projectId,
    severity: "warning",
    title: "Finished work did not go to the main branch: it needs a person",
    detail: `The app puts finished, tested work on the main branch (${defaultBranch}) by itself, about once an hour, and the live app is updated from there. This time it stopped: ${reason}. The live app keeps the version it has; no work is lost.`,
    recommendation: `This needs the person who looks after the factory's code: tell them about this notice. The app tries again within the hour. To stop it from doing this by itself, set "Merging into main" to "Ask me" on the Autonomy page.`,
    link: `/projects/${projectId}/autonomy`,
    key: "main-move/refused"
  });
  recordAutopilotEvent({ projectId, ruleId: "merge_to_default_branch", kind: "blocked", summary: "Finished work did not go to the main branch", outcome: reason });
  return finish(projectId, record, { state: "refused", reason }, now);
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

  const merges = recordedMerges(projectId);
  const operator = new Set(listOperatorCommits(projectId).map((entry) => entry.commit));
  const unrecorded = chain.findIndex((commit) => !merges.has(commit) && !operator.has(commit));
  const recorded = unrecorded === -1 ? chain : chain.slice(0, unrecorded);
  if (!recorded.length) {
    logger.warn("the next commit is not recorded", { projectId, commit: chain[0] });
    return refuse(projectId, attempt, "the next change waiting was not made by the app's own merging, so the app does not know that it was checked", now, parent.defaultBranch);
  }

  // The door to main: nothing after the newest commit it allows is looked at. A refusal, a failure or no answer moves
  // nothing; the owner is asked about what waits by the door's own daily question (raiseMainDoorQuestions).
  const door = deps.door ?? realDoor(deps.mode);
  let allowedUpTo: MainDoorVerdict | undefined;
  try {
    allowedUpTo = await door.newest(projectId, defaultTip);
  } catch (error) {
    logger.error("the door to main failed", { projectId, error: serializeError(error) });
    noteDoorUnavailable(projectId, "newestForMain threw");
    return finish(projectId, attempt, { state: "waiting", reason: "the app could not check whether the waiting work needs your answer first" }, now);
  }
  const doorIndex = allowedUpTo ? chain.indexOf(allowedUpTo.commit) : -1;
  if (!allowedUpTo || doorIndex === -1) {
    return finish(projectId, attempt, { state: "waiting", reason: "the waiting work needs your answer to the daily question about it first, or could not be checked yet" }, now);
  }
  const allowed = recorded.slice(0, doorIndex + 1);

  let target: string | undefined;
  for (const commit of [...allowed].reverse().slice(0, MAX_CI_LOOKUPS)) {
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
    return finish(projectId, attempt, { state: "waiting", reason: "no recorded commit of rf/integration has passed GitHub CI yet" }, now);
  }

  const moving = chain.slice(0, chain.indexOf(target) + 1);
  const sessionIds = [...new Set(moving.map((commit) => merges.get(commit)).filter((id): id is string => Boolean(id)))];
  let findings: MainMoveFinding[];
  try {
    findings = (deps.guards ?? MAIN_MOVE_GUARDS).flatMap((guard) => guard({ projectId, from: defaultTip, to: target, chain: moving, sessionIds }));
  } catch (error) {
    logger.error("a must-ask guard failed", { projectId, error: serializeError(error) });
    findings = [{ guard: "guard_failed", reason: "the app could not check the open questions that only a person decides" }];
  }
  if (findings.length) {
    return refuse(projectId, attempt, findings.map((finding) => finding.reason).join("; "), now, parent.defaultBranch);
  }

  // Asked again about exactly the commit that goes, from the tip it was read at: what the door allowed for a later commit
  // need not hold for this one.
  let verdict: MainDoorVerdict;
  try {
    verdict = await door.check({ projectId, commit: target, main: defaultTip });
  } catch (error) {
    logger.error("the door to main failed", { projectId, error: serializeError(error) });
    noteDoorUnavailable(projectId, "mayGoToMain threw");
    return finish(projectId, attempt, { state: "waiting", reason: "the app could not check whether the waiting work needs your answer first" }, now);
  }
  if (!verdict.allowed || verdict.commit !== target) {
    logger.info("the door to main holds the commit", { projectId, commit: target, reasons: verdict.reasons });
    return finish(projectId, attempt, { state: "waiting", reason: "the waiting work needs your answer to the daily question about it first" }, now);
  }

  saveRecord(projectId, { ...attempt, phase: "pushing", from: defaultTip, to: target, at: new Date(now).toISOString() });
  const pushed = (deps.push ?? fastForwardMain)({ ...git, source: INTEGRATION_BRANCH, target, expectedTip: defaultTip });
  if (!pushed.ok) {
    logger.warn("the push of the default branch was refused", { projectId, error: pushed.errorDescription ?? pushed.error });
    return refuse(projectId, { ...attempt }, `GitHub did not accept the change (it said: ${pushed.errorDescription ?? pushed.error})`, now, parent.defaultBranch);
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
