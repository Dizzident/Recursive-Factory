import { availableParallelism, loadavg } from "node:os";
import { compareWithAcceptance, latestAcceptance, refusalToCarry, stillAt, verifiedIntegrationTip } from "@/lib/autonomy/acceptance-carry";
import type { Comparison } from "@/lib/autonomy/acceptance-carry";
import { isHostDraining } from "@/lib/agent-host/backoff";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { carriedEscalations, carryAgentRequest, carryEscalations, carryOpenRequests, carryPoints, carryUnshown, closeTakenOver, escalationNote, escalationsOf, linesForAgent, linesForReviews, pointsOf, quotedLines, reportUnansweredEscalations, requestOfMessage, settleMissingReviews, takeOverEarlier, unansweredPoints, unshownNote } from "@/lib/autonomy/carried-escalations";
import { APPROVE_OPTION, requestDecision } from "@/lib/autonomy/decisions";
import { checkRetrySpend, clearFailures, failureCount, recordFailure } from "@/lib/autonomy/guards";
import { agentWords, decideSessionAcceptance, detectHardStops, personRequest } from "@/lib/autonomy/policy";
import type { AcceptanceChecks, GateOutcome, HardStopCategory } from "@/lib/autonomy/policy";
import { autopilotActorUserId, loadPolicy } from "@/lib/autonomy/policy-store";
import { recordCarriedAcceptance } from "@/lib/autonomy/skipped-questions";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { buildProfileHandBackMessage, canEnforce, describeProfileItem, judgeChangedFiles, parseProfileContent, unmetEnforced } from "@/lib/developer-profile";
import type { ProfileItem } from "@/lib/developer-profile";
import { buildHandBackMessage, handBackDetail, INTEGRATION_BRANCH, isCommitId, isHandedBack } from "@/lib/integration-state";
import { handBackBranch, refreshHandBack } from "@/lib/integration-handback";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import type { MustAskEffect } from "@/lib/must-ask/effects";
import { describeMustAsk, mustAskOfChange, mustAskRule, takesEffectWhenPushed, uncheckedEffect } from "@/lib/must-ask/gate";
import { recordPublishCheck } from "@/lib/must-ask/publish";
import { MUST_ASK_ITEMS } from "@/lib/must-ask/items";
import { leftForOwner, settleQuestion } from "@/lib/must-ask/settle";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { reportLoosenings } from "@/lib/records/loosenings";
import { buildOwnerHandBackMessage, describeOwnerDecisions, diffHardStopPaths, isSessionWords, ownersToSettle, readJudgedChange, recordSecurityChanges, securityReviewOf } from "@/lib/playbooks/owner-review";
import type { OwnerDecisionSummary } from "@/lib/playbooks/owner-review";
import type { OwnerGateDeps, OwnerGateResult } from "@/lib/playbooks/owner-review";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { REVIEW_METHOD } from "@/lib/playbooks/review-reuse";
import { recordTestRun } from "@/lib/playbooks/test-reruns";
import { describeInstructionCandidates, instructionVersionKey } from "@/lib/playbooks/builder-instructions";
import { checkTimeoutKey, findDecisionByKey, getDeveloperProfile, getParentRepositoryByProjectId, getPlaybook, getSessionById, listSessionsForProject, patchSession, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { hasPackageScript } from "@/lib/package-scripts";
import { areasFromPaths, changedPathsFromPlanText } from "@/lib/dispatch/areas";
import { quote, redactText } from "@/lib/playbooks/text";
import { whileCheckRuns } from "@/lib/check-activity";
import { runAsProjectUserAsync } from "@/lib/project-user-runtime";
import type { AsyncRunResult } from "@/lib/project-user-runtime";
import { sessionWorkingDirectory, sharedCheckoutPath } from "@/lib/session-workspace";
import { transitionSession } from "@/lib/session-lifecycle";
import type { AcceptedSecurityReview, DeveloperProfileContent, OwnerView, ReviewPoint, Session, SessionReviewRecord } from "@/lib/types";
import { evaluateDeliveryTurn } from "@/lib/workflows/delivery";

const logger = getLogger("autonomy.finished-work");

const GIT_TIMEOUT_MS = 60_000;
const TYPECHECK_TIMEOUT_MS = 5 * 60_000;
// The whole suite: about 10 minutes on a quiet host, 15 or more on a busy one (other programs, and sessions running
// their own tests). A run past this limit is reported as timed out and never counts as passed; 10 minutes failed three
// merges on 2026-12-23 (operator).
const TEST_TIMEOUT_MS = 30 * 60_000;
const LINT_TIMEOUT_MS = 5 * 60_000;
/** How much lower than the app a session's own checks run, so that they give way to the serial integration checks. */
export const CHECK_NICENESS = 5;
const OUTPUT_TAIL = 1500;
/** More than any real list of changed files; a longer one counts as unreadable, never as cut short. */
const MAX_FILE_LIST_BYTES = 4 * 1024 * 1024;

/** Runs a command in the project's checkout as the project user. Injected in tests. */
export type CheckoutRunner = (input: {
  projectId: string;
  cwd: string;
  command: "git" | "npm";
  args: string[];
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  maxStdoutBytes?: number;
  niceness?: number;
}) => Promise<AsyncRunResult & { overflowed?: boolean }>;

export const defaultCheckoutRunner: CheckoutRunner = (input) => runAsProjectUserAsync(input);

/** What is said about a check stopped at its time limit; `report` holds what was measured, when anything was. */
export function checkTimeoutMessage(timeoutMs: number, report?: string): string {
  return [
    `Timed out after ${Math.round(timeoutMs / 60_000)} minutes.`,
    ...(report ? [report] : []),
    "This check did not pass and gave no result. The host may have been busy, and a hang in the code can also cause this. Run the check again before searching for a bug."
  ].join(" ");
}

export interface CheckoutInspection extends AcceptanceChecks {
  branch: string;
  /** The commit checked out when the inspection began; the approval record must be about this one. */
  commit?: string;
  defaultBranch: string;
  dirtyFiles: string[];
  /** Files the session's commits change, from the integration branch; undefined when they could not be read. */
  changedFiles?: string[];
  typecheckOutput?: string;
  testsOutput?: string;
  lintOutput?: string;
  /** The checks stopped at their time limit. Their status is "failed": nothing that reads it takes them for passed. */
  timedOut?: CheckName[];
}

export type CheckName = "typecheck" | "tests" | "lint";

export interface FinishedWorkDeps {
  /** The clock a check is timed with, and the host's load when it is stopped. Injected in tests. */
  now?: () => number;
  hostLoad?: () => { load: number[]; cpus: number };
  runner?: CheckoutRunner;
  /** Whether the checkout's package.json defines an npm script. */
  hasScript?: (cwd: string, name: string) => boolean;
  /** Owner review gate: fakes for the one-shot, collectors and the change set. */
  owner?: OwnerGateDeps;
  startAgent?: typeof startAgentInBackground;
  /** Git mode for reading rf/integration before a hand-back is repeated (tests use real git). */
  gitMode?: GitRuntimeMode;
}

// Terminal colour/cursor codes (ESC [ ... letter) that test runners print.
const ANSI_PATTERN = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * A readable summary of check output for a decision request: terminal colour codes and the app's own JSON log lines
 * are removed, failing tests and the result lines come first, then the end of the remaining output.
 */
export function summarizeCheckOutput(output: string): string {
  const lines = output
    .replace(ANSI_PATTERN, "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && !line.trimStart().startsWith("{\""));
  const failing = [...new Set(lines.filter((line) => /^\s*(FAIL|×|✗)\s/.test(line)).map((line) => line.trim().replace(/\s+/g, " ")))].slice(0, 10);
  const results = lines.filter((line) => /^\s*(Test Files|Tests)\s/.test(line)).map((line) => line.trim());
  const rest = redactText(lines.join("\n"));
  const restTail = rest.length > OUTPUT_TAIL ? `…${rest.slice(-OUTPUT_TAIL)}` : rest;
  const head = [
    ...(failing.length ? ["Failing:", ...failing.map((line) => `- ${redactText(line)}`)] : []),
    ...results.map((line) => redactText(line))
  ];
  return head.length ? `${head.join("\n")}\n\nEnd of the output:\n${restTail}` : restTail;
}

function tail(output: string): string {
  return summarizeCheckOutput(output.trim());
}

/**
 * Looks at the session's checkout (its own worktree) the way a reviewer would: which branch, how many commits ahead of the default branch,
 * whether anything is unsaved, and whether the type check, tests and lint check pass. Runs as the project user.
 */
export async function inspectCheckout(projectId: string, deps: FinishedWorkDeps = {}, sessionId?: string, turnEndedAt?: string): Promise<CheckoutInspection> {
  const runner = deps.runner ?? defaultCheckoutRunner;
  const hasScript = deps.hasScript ?? hasPackageScript;
  // A session is inspected in its own worktree; the shared checkout only for legacy sessions or when no session is named.
  const session = sessionId ? getSessionById(sessionId) : undefined;
  const cwd = session ? sessionWorkingDirectory(session) : sharedCheckoutPath(projectId);
  const defaultBranch = getParentRepositoryByProjectId(projectId)?.defaultBranch ?? "main";
  const git = (args: string[]) => runner({ projectId, cwd, command: "git", args, timeoutMs: GIT_TIMEOUT_MS });

  const commit = await git(["--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}"]);
  const head = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = head.status === 0 ? head.stdout.trim() : "";
  // A session's own work is what came after the commit its branch started from: it may have started from the integration
  // branch, whose commits are ahead of the default branch without being this session's. Older sessions have no record.
  const sinceStart = session?.baseCommit ? await git(["rev-list", "--count", `${session.baseCommit}..HEAD`]) : undefined;
  const remoteAhead = sinceStart?.status === 0 ? sinceStart : await git(["rev-list", "--count", `origin/${defaultBranch}..HEAD`]);
  const localAhead = remoteAhead.status === 0 ? remoteAhead : await git(["rev-list", "--count", `${defaultBranch}..HEAD`]);
  const counted = localAhead.status === 0 && /^\d+$/.test(localAhead.stdout.trim());
  const commitsAhead = counted ? Number(localAhead.stdout.trim()) : 0;
  const status = await git(["status", "--porcelain"]);
  const dirtyFiles = status.status === 0 ? status.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : ["(status unavailable)"];
  const clean = status.status === 0 && dirtyFiles.length === 0;

  const inspection: CheckoutInspection = {
    ...(commit.status === 0 && isCommitId(commit.stdout.trim()) ? { commit: commit.stdout.trim() } : {}),
    branch,
    defaultBranch,
    commitsAhead,
    ...(counted ? {} : { commitsUnknown: true as const }),
    clean,
    dirtyFiles,
    onDefaultBranch: branch === defaultBranch,
    typecheck: "unavailable",
    tests: "unavailable",
    lint: "skipped"
  };
  if (commitsAhead <= 0 || !clean) {
    return inspection;
  }

  const now = deps.now ?? Date.now;
  const hostLoad = deps.hostLoad ?? (() => ({ load: loadavg(), cpus: availableParallelism() }));
  const check = async (name: CheckName, script: string, timeoutMs: number): Promise<["passed" | "failed" | "unavailable", string | undefined]> => {
    if (!hasScript(cwd, script)) {
      return ["unavailable", `The project has no "${script}" script.`];
    }
    const started = now();
    const result = await whileCheckRuns({ projectId, sessionId, check: name, of: "turn" }, () => runner({ projectId, cwd, command: "npm", args: script === "test" ? ["test"] : ["run", script], timeoutMs, niceness: CHECK_NICENESS }));
    if (result.timedOut) {
      const elapsed = ((now() - started) / 60_000).toFixed(1);
      // Written at once, so a restart during a later check keeps it: this turn is not accepted on a later run.
      if (sessionId && turnEndedAt) writeMetadataValue(checkTimeoutKey(sessionId), turnEndedAt);
      (inspection.timedOut ??= []).push(name);
      const { load, cpus } = hostLoad();
      return ["failed", checkTimeoutMessage(timeoutMs, `It ran ${elapsed} minutes; host load ${load.map((value) => value.toFixed(2)).join(", ")} (1, 5 and 15 minute averages) on ${cpus} CPUs.`)];
    }
    return [result.status === 0 ? "passed" : "failed", tail(`${result.stdout}\n${result.stderr}`)];
  };
  // Read before the checks, so the result is filed under the commit that was tested.
  const tested = await git(["rev-parse", "HEAD"]).catch(() => undefined);
  [inspection.typecheck, inspection.typecheckOutput] = await check("typecheck", "typecheck", TYPECHECK_TIMEOUT_MS);
  [inspection.tests, inspection.testsOutput] = await check("tests", "test", TEST_TIMEOUT_MS);
  if (tested?.status === 0 && inspection.tests !== "unavailable") {
    // A record for the Quality Manager's flaky-test list only: failing to keep it never changes the check.
    try {
      const timedOut = inspection.timedOut?.includes("tests") ? { timedOut: true as const } : {};
      recordTestRun(projectId, { commit: tested.stdout.trim(), result: inspection.tests, at: new Date().toISOString(), ...timedOut });
    } catch (error) {
      logger.warn("could not record a test result", { projectId, sessionId, error: serializeError(error) });
    }
  }
  // A project without a lint script is not held to one.
  if (hasScript(cwd, "lint")) {
    const [status, output] = await check("lint", "lint", LINT_TIMEOUT_MS);
    inspection.lint = status === "passed" ? "passed" : "failed";
    inspection.lintOutput = output;
  }
  return inspection;
}

/** Whether there may be saved work. A count that failed is not a count of none. */
const mayHaveCommits = (inspection: CheckoutInspection): boolean => inspection.commitsAhead > 0 || inspection.commitsUnknown === true;

export type AgentMessageKind = "question" | "blocker" | "done";

const BLOCKER_PATTERN =
  /\b(i am blocked|i'm blocked|blocked on|cannot proceed|can't proceed|unable to (continue|proceed)|need(s)? (a |your )?(human|decision|input|confirmation|clarification|approval|permission)|requires? (a )?human|waiting (for|on) (you|your|a human))\b/i;
const QUESTION_PATTERN = /\b(should i|shall i|do you want|would you like|which (option|approach|one)|please (confirm|let me know|choose|provide|advise)|let me know (if|whether|which))\b/i;

/**
 * Once a session has commits, the files it really changed are its areas (plus the files its plan declared): a guess from
 * a long brief that names many documents kept unrelated work waiting behind it (s-1230 held back three sessions).
 */
async function recordChangedAreas(session: Session, inspection: CheckoutInspection, deps: FinishedWorkDeps): Promise<string[] | undefined> {
  if (!mayHaveCommits(inspection)) return [];
  const runner = deps.runner ?? defaultCheckoutRunner;
  const git = (base: string) => runner({ projectId: session.projectId, cwd: sessionWorkingDirectory(session), command: "git", args: ["diff", "--name-only", "--no-renames", `${base}...HEAD`], timeoutMs: GIT_TIMEOUT_MS });
  try {
    // Measured from the integration branch, so other sessions' accepted work merged into this branch is not counted.
    let diff = await git(INTEGRATION_BRANCH);
    if (diff.status !== 0) diff = await git(session.baseCommit ?? `origin/${inspection.defaultBranch}`);
    if (diff.status !== 0) return undefined;
    const files = diff.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    if (!files.length) return files;
    const areas = [...new Set([...areasFromPaths(files), ...areasFromPaths(changedPathsFromPlanText(session.plan))])].sort();
    patchSession(session.id, { areas });
    return files;
  } catch (error) {
    logger.warn("could not record the files a session changed", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    return undefined;
  }
}

/** Did the agent end its turn by asking something or by reporting that it cannot continue? */
export function classifyAgentMessage(text: string | undefined): AgentMessageKind {
  const message = (text ?? "").trim();
  if (!message) {
    return "done";
  }
  // A blocker is said up front or at the end. The body of a long final report describes the work and the app ("a release
  // needs a person's approval"), which matched as a blocker four times on finished sessions; quoted lines are not the
  // agent speaking either.
  const paragraphs = agentWords(message).map((paragraph) => paragraph.split("\n").filter((line) => !/^\s*>/.test(line)).join("\n").trim()).filter(Boolean);
  const lastParagraph = paragraphs[paragraphs.length - 1] ?? message;
  const spoken = paragraphs.length > 2 ? `${paragraphs[0]}\n\n${lastParagraph}` : paragraphs.join("\n\n");
  if (BLOCKER_PATTERN.test(spoken) || detectHardStops(spoken).includes("agent_requested")) {
    return "blocker";
  }
  if (/\?\s*$/.test(lastParagraph.trim()) || QUESTION_PATTERN.test(lastParagraph)) {
    return "question";
  }
  return "done";
}

function titleOf(session: Session): string {
  const firstLine = session.initialPrompt.split("\n").find((line) => line.trim()) ?? session.id;
  return firstLine.replace(/^#+\s*/, "").slice(0, 80);
}

const CHECK_LABEL: Record<CheckName, string> = { typecheck: "The type check", tests: "The tests", lint: "The lint check" };

/** What a person is told about checks stopped at their time limit, and about an earlier one of the same turn. */
function timeoutReport(inspection: CheckoutInspection, timedOutEarlier: boolean): string[] {
  const output = { typecheck: inspection.typecheckOutput, tests: inspection.testsOutput, lint: inspection.lintOutput };
  if (inspection.timedOut?.length) return inspection.timedOut.map((name) => `${CHECK_LABEL[name]} timed out. ${output[name]}`);
  return timedOutEarlier ? ["An earlier check of this turn timed out, so the app does not accept this work on its own."] : [];
}

function plainChecks(inspection: CheckoutInspection, timedOutEarlier: boolean): string {
  const word = (name: CheckName) => {
    if (inspection.timedOut?.includes(name)) return "TIMED OUT";
    return inspection[name] === "passed" ? "passed" : inspection[name] === "failed" ? "FAILED" : "not run";
  };
  return [
    `Branch: ${inspection.branch || "(unknown)"}`,
    `Saved changes (commits) ahead of ${inspection.defaultBranch}: ${inspection.commitsUnknown ? "could not be counted" : inspection.commitsAhead}`,
    `Unsaved changes: ${inspection.clean ? "none" : inspection.dirtyFiles.slice(0, 5).join(", ")}`,
    `Type check: ${word("typecheck")}`,
    `Tests: ${word("tests")}`,
    `Lint: ${word("lint")}`,
    ...timeoutReport(inspection, timedOutEarlier)
  ].join("\n");
}

export type FinishedWorkResult =
  | { action: "skipped"; reason: string }
  | { action: "accepted"; sessionId: string; gate: GateOutcome; inspection: CheckoutInspection }
  | { action: "asked"; sessionId: string; decisionId: string; created: boolean; gate?: GateOutcome; inspection?: CheckoutInspection }
  | { action: "owner_changes_requested"; sessionId: string; reasons: string[] }
  /** Unsaved changes or failing checks: sent back to the agent with the problems, without asking a person. */
  | { action: "unfinished_handed_back"; sessionId: string; reasons: string[] }
  | { action: "integration_update_requested"; sessionId: string };

const evaluating = new Set<string>();

/** The finished turn being evaluated. `id` is `AgentTurnState.id`, undefined only for a turn stored before turns had one. */
export interface FinishedTurn {
  id: string | undefined;
  endedAt: string;
  lastText?: string;
}

/** Logger and names shared by the phases of one finished turn. */
function turnContext(sessionId: string, turn: FinishedTurn) {
  const session = getSessionById(sessionId)!;
  const projectId = session.projectId;
  return {
    session,
    projectId,
    title: titleOf(session),
    link: `/projects/${projectId}/sessions/${sessionId}`,
    log: logger.withRequestContext({ projectId, sessionId, userId: session.userId, requestId: `autopilot-${sessionId}-${turn.endedAt}` })
  };
}

/**
 * Applies the session_acceptance rule to a session whose agent has finished its turn: auto-complete it (which pushes
 * the branch as before) or raise a decision. An agent that ended by asking a question gets that question raised in
 * plain language instead. Each idle turn is evaluated at most once: every outcome except acceptance leaves a decision
 * whose dedupe key names the turn. The order of the phases below is the change delivery workflow's (lib/workflows).
 */
export async function evaluateFinishedSession(sessionId: string, deps: FinishedWorkDeps = {}): Promise<FinishedWorkResult> {
  const session = getSessionById(sessionId);
  if (!session || session.status !== "executing") {
    return { action: "skipped", reason: "not executing" };
  }
  const turn = session.agentTurn;
  if (!turn || turn.state !== "idle" || turn.subtype !== "success" || !turn.endedAt) {
    return { action: "skipped", reason: "the agent is still working" };
  }
  if (evaluating.has(sessionId)) {
    return { action: "skipped", reason: "already being checked" };
  }
  // A turn that already led to a decision has been evaluated: re-evaluating it on every scan re-ran the owners'
  // reviews every five minutes while the decision waited (38 reviews of one session).
  if (
    findDecisionByKey(session.projectId, `accept:${sessionId}:${turn.endedAt}`) ||
    findDecisionByKey(session.projectId, `agent_question:${sessionId}:${turn.endedAt}`)
  ) {
    return { action: "skipped", reason: "already decided for this turn" };
  }
  // Neither a send-back nor an answer reaches an agent now; a later scan looks at the turn again.
  if (isHostDraining()) {
    return { action: "skipped", reason: "the agent host is being updated" };
  }
  evaluating.add(sessionId);
  try {
    return await evaluateDeliveryTurn(sessionId, { id: turn.id, endedAt: turn.endedAt, lastText: turn.lastText }, deps);
  } finally {
    evaluating.delete(sessionId);
  }
}

/**
 * Whether work sent back to update onto rf/integration contains it now. What is checked out must be the commit of the
 * session's own branch (the one integration merges), and it must contain the current tip of rf/integration. The commit
 * named in the hand-back only adds a condition while it is still on rf/integration; it never replaces the tip, and no
 * older commit counts instead. Replace refs, grafts and the commit-graph file are ignored by the ancestry questions; a
 * grafts file git lists and a shallow clone are refused too; any git error means "not contained". Git runs as the
 * project user. Agents of the project can write the repository, including these branches and during the check, so this is
 * not tamper-proof (docs/security/threat-model.md, gap 27).
 */
async function containsIntegration(session: Session, deps: FinishedWorkDeps): Promise<boolean> {
  const runner = deps.runner ?? defaultCheckoutRunner;
  const cwd = sessionWorkingDirectory(session);
  const git = (args: string[], env?: NodeJS.ProcessEnv) => runner({ projectId: session.projectId, cwd, command: "git", args, timeoutMs: GIT_TIMEOUT_MS, env });
  // Git reads a grafts file in places a listing of it can miss, so these questions are pointed at an empty one.
  const isAncestor = (commit: string, of: string) =>
    git(["--no-replace-objects", "-c", "core.commitGraph=false", "merge-base", "--is-ancestor", commit, of], { GIT_GRAFT_FILE: "/dev/null" } as unknown as NodeJS.ProcessEnv);
  const tip = `refs/heads/${INTEGRATION_BRANCH}`;
  try {
    const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (common.status !== 0 || !common.stdout.trim()) return false;
    // Listed by git itself, so the file is looked at as the project user.
    const grafts = await git(["-C", common.stdout.trim(), "--git-dir=.", "--work-tree=.", "ls-files", "--others", "--cached", "--", "info/grafts"]);
    if (grafts.status !== 0 || grafts.stdout.trim()) return false;
    const shallow = await git(["rev-parse", "--is-shallow-repository"]);
    if (shallow.status !== 0 || shallow.stdout.trim() !== "false") return false;
    // The exact ref: a name lookup could take a tag of the same name for a missing branch.
    if ((await git(["show-ref", "--verify", "--quiet", tip])).status !== 0) return false;
    const head = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
    const own = await git(["rev-parse", "--verify", `refs/heads/${handBackBranch(session)}^{commit}`]);
    if (head.status !== 0 || own.status !== 0 || !head.stdout.trim() || head.stdout.trim() !== own.stdout.trim()) return false;
    if ((await isAncestor(tip, "HEAD")).status !== 0) return false;
    const saved = session.integrationState?.integrationCommit;
    if (!isCommitId(saved)) return true;
    const stillOnIntegration = await isAncestor(saved, tip);
    if (stillOnIntegration.status === 1) return true;
    return stillOnIntegration.status === 0 && (await isAncestor(saved, "HEAD")).status === 0;
  } catch (error) {
    logger.warn("could not check that a branch contains the integration branch", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    return false;
  }
}

/** A person's answer, a new message or the end of the session came while this turn was checked: nothing is decided on it. */
const MOVED_ON = { action: "skipped", reason: "the session went on or ended while its work was checked" } as const;

/** Whether the session is no longer waiting after exactly this turn. A session opened again after it ended is not, although its last turn still shows. */
export function hasMovedOn(sessionId: string, turn: FinishedTurn): boolean {
  const session = getSessionById(sessionId);
  return session?.status !== "executing" || session.agentTurn?.state !== "idle" || session.agentTurn.id !== turn.id || session.agentTurn.endedAt !== turn.endedAt;
}

/** Drops what was approved, except once the session has ended: an acceptance given meanwhile is the merge's to read. */
function forgetApproval(sessionId: string): void {
  if (getSessionById(sessionId)?.status === "executing" && getSessionById(sessionId)?.reviewRecord) patchSession(sessionId, { reviewRecord: undefined });
}

/** Marks the stored approval while its commit is reviewed again, or takes the mark away. */
function noteRecheck(sessionId: string, running: boolean): void {
  const record = getSessionById(sessionId)?.reviewRecord;
  if (record && Boolean(record.recheck) !== running) patchSession(sessionId, { reviewRecord: { ...record, recheck: running ? true : undefined } });
}

/** Whether the checkout is still at the commit the stored approval is about; false when that cannot be told. */
async function isAtApprovedCommit(session: Session, deps: FinishedWorkDeps): Promise<boolean> {
  try {
    const head = await (deps.runner ?? defaultCheckoutRunner)({ projectId: session.projectId, cwd: sessionWorkingDirectory(session), command: "git", args: ["--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}"], timeoutMs: GIT_TIMEOUT_MS });
    return head.status === 0 && isCommitId(head.stdout.trim()) && head.stdout.trim() === session.reviewRecord?.commit;
  } catch (error) {
    logger.warn("could not compare the checkout with the approved commit", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    return false;
  }
}

/** What an accept question shows of the owners' questions that still wait, and the ids its answer settles. */
function waitingEscalations(sessionId: string): { /** All of it. */ note: string; /** What the owners said, and apart from it the session's own words. */ owners: string; session: string; action: { escalations?: string[]; waiting?: ReviewPoint[] } } {
  const entries = carriedEscalations(sessionId);
  const noteOn = (some: typeof entries) => (some.length ? `\n\n${escalationNote(some)}` : "");
  return entries.length ? { note: noteOn(entries), owners: noteOn(entries.filter((entry) => !isSessionWords(entry))), session: noteOn(entries.filter(isSessionWords)), action: { escalations: entries.map((entry) => entry.id), waiting: entries.map(({ ownerId, ownerName, kind, text, commit, needsPerson, calledOrdinary }) => ({ ownerId, ownerName, kind, text, ...(commit ? { commit } : {}), ...(needsPerson ? { needsPerson } : {}), ...(calledOrdinary ? { calledOrdinary } : {}) })) } } : { note: "", owners: "", session: "", action: {} };
}

/** The agent's own request for a person, anywhere in its last message: a hard stop. */
const agentRequestedPerson = (turn: FinishedTurn): boolean => personRequest(turn.lastText) !== undefined;

/** Points a reader of a long message at the part that asks; the whole message follows it. */
const whereItAsks = (message: string): string => {
  const part = message.length > 1200 ? personRequest(message) : undefined;
  return part ? `Where it asks:\n${quotedLines(part)}\n\n` : "";
};

export type TurnCheck = { proceed: false; result: FinishedWorkResult } | { proceed: true; inspection: CheckoutInspection };

/** Phase 1: a question or blocker, an unfinished integration hand-back, then the checkout's state and checks. */
export async function checkFinishedTurn(sessionId: string, turn: FinishedTurn, deps: FinishedWorkDeps = {}): Promise<TurnCheck> {
  const { session, projectId, title, link, log } = turnContext(sessionId, turn);
  const messageKind = classifyAgentMessage(turn.lastText);
  carryOpenRequests(sessionId, turn.endedAt);
  // What was approved for an earlier turn holds for one commit only. While the agent just reports again on that very
  // commit it stays, so a person who answers the earlier question meanwhile is not asked again, unless this check finds
  // something that question did not show (`moveOn`). Until it ends, the merge asks the owners. Work resumed after its
  // acceptance starts over.
  if (session.reviewRecord) {
    if (messageKind !== "done" || session.reviewRecord.personAccepted || session.reviewRecord.operatorAccepted || !(await isAtApprovedCommit(session, deps))) forgetApproval(sessionId);
    else noteRecheck(sessionId, true);
  }
  if (messageKind !== "done") {
    // A request for a person above a closing question counts too. Then the message is shown whole, however long it is.
    const stuck = messageKind === "blocker" || agentRequestedPerson(turn);
    const said = requestOfMessage(turn.lastText ?? "");
    const { item, created } = requestDecision({
      projectId,
      dedupeKey: `agent_question:${sessionId}:${turn.endedAt}`,
      title: messageKind === "question" ? `The agent has a question: ${title}` : `The agent is stuck: ${title}`,
      question:
        messageKind === "question"
          ? "The agent working on this stopped to ask you something. What should it do?"
          : "The agent working on this says it cannot continue without a person. What should it do?",
      context: `${stuck ? whereItAsks(said) : ""}What the agent said:\n${quotedLines(stuck ? said : said.slice(-1200))}\n\nThe app cannot answer this for you. Your answer is sent to the agent and it carries on.`,
      options: [
        { id: "answer", label: "Answer the agent", description: "Send your answer and let the agent continue.", needsText: true },
        { id: "stop", label: "Stop this work", description: "Mark the session as failed. Nothing is published." }
      ],
      ruleId: stuck ? "hard_stop:agent_requested" : "agent_question",
      link,
      action: { type: "agent_question", sessionId, ...(stuck ? { request: said } : {}) }
    });
    log.info("agent question raised", { decisionId: item.id, created, kind: messageKind });
    return { proceed: false, result: { action: "asked", sessionId, decisionId: item.id, created } };
  }

  // The lists Security compares with the diff (decision 0060). A later report without them leaves the last ones standing.
  const reported = reportLoosenings(turn.lastText, turn.endedAt ?? "");
  if (reported) patchSession(sessionId, { reportedLoosenings: reported });

  const policy = loadPolicy(projectId);

  // Work sent back because it conflicted with (or broke) the integration branch is only done once the branch contains
  // that branch. Without this check an agent that answered something else (e.g. a restart's "continue the plan") went
  // straight to the owners' review and was accepted with the conflict still there.
  const handedBack = session.integrationState?.status;
  if (isHandedBack(handedBack)) {
    if (!(await containsIntegration(session, deps))) {
      if (hasMovedOn(sessionId, turn)) return { proceed: false, result: MOVED_ON };
      forgetApproval(sessionId);
      if (agentRequestedPerson(turn)) carryAgentRequest(sessionId, turn.lastText!);
      const attempts = recordFailure("integration_update", sessionId);
      const detail = handBackDetail(session);
      // A session a person retried is resumed only within the spend budget; over it, a person is asked.
      const overBudget = session.integrationState?.retried && checkRetrySpend(policy.rules, projectId, sessionId).outcome === "ask";
      if (attempts <= policy.rules.escalation.maxFailures && !overBudget) {
        const info = refreshHandBack(session, { kind: handedBack, cwd: sessionWorkingDirectory(session), mode: deps.gitMode });
        const started = await (deps.startAgent ?? startAgentInBackground)({
          sessionId,
          message: `Your branch does not contain the latest ${INTEGRATION_BRANCH} yet, so this is not finished.\n\n${buildHandBackMessage(handedBack, detail, info)}`
        });
        if (started.ok) {
          recordAutopilotEvent({
            projectId,
            ruleId: "session_acceptance",
            kind: "automatic",
            summary: `Asked ${sessionId} again to update onto ${INTEGRATION_BRANCH}`,
            outcome: "The agent finished without merging the integration branch it was sent back for.",
            refs: { sessionId }
          });
          return { proceed: false, result: { action: "integration_update_requested", sessionId } };
        }
        log.warn("could not hand work back to update onto the integration branch", { reason: started.reason });
      }
      const waiting = waitingEscalations(sessionId);
      const { item, created } = requestDecision({
        projectId,
        dedupeKey: `accept:${sessionId}:${turn.endedAt}`,
        title: `Review finished work: ${title}`,
        question: "The agent says it has finished, but its branch still does not include the other accepted work it conflicted with. What should happen?",
        // Not checked: accepting it would publish a branch nobody read, which only a person may let happen.
        mustAsk: [uncheckedEffect(session, turn.endedAt)],
        context: `${describeMustAsk([uncheckedEffect(session, turn.endedAt)])}\n\nIt was asked ${attempts} time${attempts === 1 ? "" : "s"} to merge ${INTEGRATION_BRANCH} into its branch.\n\n${detail}${waiting.note}`,
        options: acceptOptions(),
        ruleId: "session_acceptance",
        link,
        action: { type: "accept_work", sessionId, ...waiting.action },
        basis: { reason: `The work still does not include other accepted work it conflicted with, after the agent was asked to merge it.` }
      });
      return { proceed: false, result: { action: "asked", sessionId, decisionId: item.id, created } };
    }
    clearFailures("integration_update", sessionId);
  }

  let inspection: CheckoutInspection;
  try {
    inspection = await inspectCheckout(projectId, deps, sessionId, turn.endedAt);
  } catch (error) {
    log.error("checkout inspection failed", { error: serializeError(error) });
    if (hasMovedOn(sessionId, turn)) return { proceed: false, result: MOVED_ON };
    forgetApproval(sessionId);
    if (agentRequestedPerson(turn)) carryAgentRequest(sessionId, turn.lastText!);
    const waiting = waitingEscalations(sessionId);
    const { item, created } = requestDecision({
      projectId,
      dedupeKey: `accept:${sessionId}:${turn.endedAt}`,
      title: `Review finished work: ${title}`,
      question: "The agent says it has finished, but the app could not check its work. Do you want to accept it?",
      mustAsk: [uncheckedEffect(session, turn.endedAt)],
      context: `${describeMustAsk([uncheckedEffect(session, turn.endedAt)])}\n\nThe app could not inspect the project's files, so it cannot vouch for the work. Open the session to look at it yourself.${waiting.note}`,
      options: acceptOptions(),
      ruleId: "session_acceptance",
      link,
      action: { type: "accept_work", sessionId, ...waiting.action },
      basis: { reason: "The app could not inspect the project's files, so it cannot vouch for the work." }
    });
    return { proceed: false, result: { action: "asked", sessionId, decisionId: item.id, created } };
  }

  if (hasMovedOn(sessionId, turn)) return { proceed: false, result: MOVED_ON };
  if (!isReviewable(inspection) || inspection.commit !== getSessionById(sessionId)?.reviewRecord?.commit) forgetApproval(sessionId);

  inspection.changedFiles = await recordChangedAreas(session, inspection, deps);

  if (checksFailed(inspection)) {
    recordFailure("checks", sessionId);
  } else if (inspection.typecheck === "passed" && inspection.tests === "passed") {
    clearFailures("checks", sessionId);
  }
  return { proceed: true, inspection };
}

function checksFailed(checks: AcceptanceChecks): boolean {
  return checks.typecheck === "failed" || checks.tests === "failed" || checks.lint === "failed";
}

/** Whether a check failed by itself, not only by being stopped at its time limit. */
function checkReallyFailed(inspection: CheckoutInspection): boolean {
  return (["typecheck", "tests", "lint"] as const).some((name) => inspection[name] === "failed" && !inspection.timedOut?.includes(name));
}

/**
 * What is unfinished about work that was saved or partly saved: unsaved changes, a failed type check, failed tests or a failed lint check.
 * Empty when nothing was saved at all (the agent may have found the task already done, which a person decides), or
 * when a check could not be run.
 */
export function unfinishedProblems(inspection: CheckoutInspection): string[] {
  if (inspection.commitsAhead <= 0 && inspection.clean) return [];
  const problems: string[] = [];
  const problem = (name: CheckName, output: string | undefined) =>
    `${CHECK_LABEL[name]} ${inspection.timedOut?.includes(name) ? "timed out" : "failed"}.${output ? `\n${redactText(output)}` : ""}`;
  if (!inspection.clean) problems.push(`Some changes are not committed: ${inspection.dirtyFiles.slice(0, 10).join(", ")}${inspection.dirtyFiles.length > 10 ? ", …" : ""}.`);
  if (inspection.typecheck === "failed") problems.push(problem("typecheck", inspection.typecheckOutput));
  if (inspection.tests === "failed") problems.push(problem("tests", inspection.testsOutput));
  if (inspection.lint === "failed") problems.push(problem("lint", inspection.lintOutput));
  return problems.map((text) => redactText(text));
}

export function buildUnfinishedHandBackMessage(problems: string[]): string {
  return [
    "The app checked your work when your turn ended, and it is not finished yet:",
    "",
    ...problems.map((problem) => `- ${problem}`),
    "",
    "Fix this, commit your work, run `npm run lint`, `npm run typecheck` and `npm test`, and end your turn only when the working copy is clean and the checks pass. If a background agent or review you started is still running, wait for it before ending your turn.",
    "Do not commit scratch output, leftovers or anything that may hold sensitive data to get a clean working copy: leave such a file, name it in your report and say a person must handle it, and the app will ask a person."
  ].join("\n");
}

/** At most this many automatic hand-backs of unfinished work per session (with the owners' rounds, below the workflow's limit of 10). */
export const MAX_UNFINISHED_HANDBACKS = 3;

// Asking for a person anywhere in the message, or leaving files a person must handle (AGENTS.md: `rm` is denied).
// Wider than classifyAgentMessage on purpose: a wrong match only means a person is asked, as before.
const PERSON_NEEDED_PATTERN =
  /\b(leftovers?|left (behind|over)|rm is denied|(cannot|can't|could not|couldn't) (delete|remove)|a person (should|must|needs to|has to|will need to)|for a person to|needs? (a )?person)\b/i;

/** Whether the agent's last message asks for a person anywhere in it, so unfinished work goes to a person, not back. */
export function asksForPerson(lastText: string): boolean {
  const own = agentWords(lastText).join("\n\n");
  return BLOCKER_PATTERN.test(own) || PERSON_NEEDED_PATTERN.test(own) || detectHardStops(own).includes("agent_requested");
}

/** Only work that passes its checks goes to the owners. */
export function isReviewable(inspection: AcceptanceChecks): boolean {
  return inspection.commitsAhead > 0 && inspection.clean && inspection.typecheck === "passed" && inspection.tests === "passed" && inspection.lint !== "failed";
}

/**
 * The files the session's commits add or change, a renamed file under its new name and no deleted one, from the same
 * base `recordChangedAreas` uses. Names only: no file is opened. Undefined when they cannot be told, or when the branch
 * is no longer at the commit the checks ran on. Agents can move the local refs, so this is not tamper-proof
 * (docs/security/threat-model.md).
 */
async function readAddedOrChangedFiles(session: Session, inspection: CheckoutInspection, deps: FinishedWorkDeps): Promise<string[] | undefined> {
  const runner = deps.runner ?? defaultCheckoutRunner;
  const cwd = sessionWorkingDirectory(session);
  const git = (args: string[]) =>
    runner({
      projectId: session.projectId,
      cwd,
      command: "git",
      args,
      timeoutMs: GIT_TIMEOUT_MS,
      env: { GIT_GRAFT_FILE: "/dev/null" } as unknown as NodeJS.ProcessEnv,
      maxStdoutBytes: MAX_FILE_LIST_BYTES
    });
  const head = async () => {
    const result = await git(["--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}"]);
    return result.status === 0 ? result.stdout.trim() : "";
  };
  const commit = inspection.commit;
  if (!commit || (await head()) !== commit) return undefined;
  /** The names a base's diff lists; undefined when it could not be read in full. */
  const changedSince = async (base: string) => {
    const result = await git(["--no-replace-objects", "-c", "core.commitGraph=false", "diff", "--name-only", "--no-renames", "--no-relative", "--diff-filter=d", "--ignore-submodules=none", "-z", `${base}...${commit}`, "--"]);
    return result.status !== 0 || result.timedOut || result.overflowed ? undefined : result.stdout.split("\0").filter(Boolean);
  };
  // Since the commit the app recorded as the session's start: a stale integration branch cannot then count other work.
  const own = await changedSince(session.baseCommit ?? `origin/${inspection.defaultBranch}`);
  if (!own && session.baseCommit) return undefined;
  // Since the integration branch: other sessions' accepted work merged into this branch is not counted.
  const unmerged = await changedSince(`refs/heads/${INTEGRATION_BRANCH}`);
  if (!unmerged) return own;
  if (!own) return unmerged;
  // Nothing left although files changed: the integration branch may have been moved onto this work.
  if (!unmerged.length && own.length) return undefined;
  const counted = new Set(unmerged);
  return own.filter((file) => counted.has(file));
}

interface ProfileCheck {
  /** What a person or the activity list is told; empty without a profile or without findings. */
  note: string;
  unmet: ProfileItem[];
  /** The profile or the changed files could not be read, and something in the profile may be enforced. */
  unreadable: boolean;
}

const NO_PROFILE: ProfileCheck = { note: "", unmet: [], unreadable: false };

/** Checks finished work against the project's developer profile. Never throws: what it cannot tell, it says. */
async function checkDeveloperProfile(session: Session, inspection: CheckoutInspection, deps: FinishedWorkDeps): Promise<ProfileCheck> {
  const { id: sessionId, projectId } = session;
  // Unknown until the profile is read: an unreadable one may enforce anything.
  let content: DeveloperProfileContent | undefined;
  const report = (note: string) => recordAutopilotEvent({ projectId, ruleId: "developer_profile", kind: "recorded", summary: `Developer profile check of ${sessionId}`, outcome: note, refs: { sessionId } });
  try {
    const profile = getDeveloperProfile(projectId);
    if (!profile) return NO_PROFILE;
    const parsed = parseProfileContent(profile);
    // A stored profile that the word check would refuse today still counts as unreadable: fail closed.
    if (!parsed.ok) throw new Error("The stored developer profile is not valid.");
    content = parsed.content;
    if (inspection.commitsAhead <= 0) return NO_PROFILE;
    const files = await readAddedOrChangedFiles(session, inspection, deps);
    if (!files) throw new Error("The changed files could not be read.");
    const items = judgeChangedFiles(content, files, inspection);
    if (!items.length) return NO_PROFILE;
    const lines = items.map(describeProfileItem);
    report(lines.join(" | "));
    // "Note only" findings stay in the activity list.
    const shown = items.filter((item) => item.mode !== "note").map((item) => `- ${describeProfileItem(item)}`);
    return { note: shown.length ? redactText(`Developer profile:\n${shown.join("\n")}`) : "", unmet: unmetEnforced(items), unreadable: false };
  } catch (error) {
    logger.warn("could not check finished work against the developer profile", { projectId, sessionId, error: serializeError(error) });
    const note = "The app could not check this work against the developer profile: the profile or the list of changed files could not be read.";
    report(note);
    return { note, unmet: [], unreadable: content ? canEnforce(content) : true };
  }
}

/** The review of the merge still comes, and reads what is kept on the session. */
const MERGE_AHEAD = new Set<string>(["queued", "merging", "conflict", "checks_failed", "changes_requested", "awaiting_review"]);

/**
 * Phase 3, after the owners' reviews (`review`; "none" when no owner is affected): hand back once with every reason,
 * ask a person, or accept per the session_acceptance rule.
 */
export async function concludeFinishedTurn(
  sessionId: string,
  turn: FinishedTurn,
  inspection: CheckoutInspection,
  review: OwnerGateResult,
  deps: FinishedWorkDeps = {}
): Promise<FinishedWorkResult> {
  const { projectId, title, link, log } = turnContext(sessionId, turn);
  const points = pointsOf(review);
  /**
   * Leaves the turn undecided. A person can have answered an earlier question meanwhile: what this review found and that
   * question did not show is kept, and holds the merge. Without anything of the kind that answer stands.
   */
  const moveOn = (): FinishedWorkResult => {
    const now = getSessionById(sessionId);
    if (!now) return MOVED_ON;
    const left = unansweredPoints(sessionId, points, inspection.commit);
    if (now.status !== "completed") {
      // The next turn is reviewed again, requests included.
      const escalated = left.filter((point) => point.kind === "escalate" || (point.kind === "unavailable" && point.ownerId !== "app" && now.status === "executing"));
      carryPoints(sessionId, escalated);
      if (escalated.length && now.status === "failed") reportUnansweredEscalations(sessionId);
      return MOVED_ON;
    }
    if (!left.length) {
      // The answer stands, except that a merge with a protected file asks the owners again (lib/integration-review.ts).
      if (now.reviewRecord?.recheck) patchSession(sessionId, { reviewRecord: { ...now.reviewRecord, recheck: undefined, acceptedDuringRecheck: true } });
      return MOVED_ON;
    }
    const merges = MERGE_AHEAD.has(now.integrationState?.status ?? "");
    // A review that could not run, which the end of the session itself can cause, is made again by the merge: the mark stays.
    const kept = merges ? left.filter((point) => point.kind !== "unavailable") : left;
    carryPoints(sessionId, kept);
    noteRecheck(sessionId, true);
    if (!merges) reportUnansweredEscalations(sessionId);
    return MOVED_ON;
  };
  if (hasMovedOn(sessionId, turn)) return moveOn();
  const policy = loadPolicy(projectId);
  // An owner that could not review an earlier round and has reviewed this one leaves nothing for a person.
  if (review.status !== "none") settleMissingReviews(sessionId, review.decisions);
  // One that could not review then and cannot now: its entry of the earlier round is still there. A review step that crashed
  // is listed under the step's id, which does not say whose review it was, so it counts as anyone's.
  const missedBefore = carriedEscalations(sessionId).filter((entry) => entry.kind === "unavailable");
  const missedAgain = (review.status === "none" ? [] : review.decisions).filter(
    (decision) => decision.decision === "unavailable" && missedBefore.some((entry) => entry.ownerId === decision.ownerId || !getPlaybook(entry.ownerId) || !getPlaybook(decision.ownerId))
  );
  // Instruction versions a person must accept: only a yes on a decision that shows one activates it.
  const instructions = (getSessionById(sessionId)?.instructionCandidates ?? []).filter(
    (candidate) => candidate.needsPerson && (inspection.changedFiles?.includes(candidate.path) ?? true)
  );
  const instructionNote = instructions.length ? `\n\n${describeInstructionCandidates(instructions)}` : "";
  // A session a person retried is resumed only within the spend budget; over it, a person is asked.
  const overBudget = Boolean(getSessionById(sessionId)?.integrationState?.retried) && checkRetrySpend(policy.rules, projectId, sessionId).outcome === "ask";
  const acceptAction = {
    type: "accept_work" as const,
    sessionId,
    ...(instructions.length ? { instructionVersions: instructions.map(instructionVersionKey) } : {})
  };
  // A check of this turn timed out, now or before a restart: a later run that passes is not accepted without a person.
  const timedOutThisTurn = readMetadataValue(checkTimeoutKey(sessionId)) === turn.endedAt;
  let profile = NO_PROFILE;
  /**
   * Stores what was judged, for the integration review; only where this turn's work is not handed back. Undefined, and
   * nothing stored, when the session has moved on meanwhile: a person's acceptance of it is not written over.
   */
  const record = async (): Promise<{ reviewedCommit?: string; base?: string; weakenings?: string[]; securityReview?: AcceptedSecurityReview[] } | undefined> => {
    const stored = await reviewRecordOf(sessionId, inspection, review, deps);
    if (hasMovedOn(sessionId, turn)) return undefined;
    // Marked until the question is asked: an earlier one can still be answered meanwhile.
    patchSession(sessionId, { reviewRecord: stored && { ...stored, recheck: true } });
    if (!stored) return {};
    let base: string | undefined;
    try {
      base = await verifiedIntegrationTip(getSessionById(sessionId)!, deps.runner ?? defaultCheckoutRunner);
    } catch (error) {
      log.warn("could not read the integration tip for the decision", { error: serializeError(error) });
    }
    if (hasMovedOn(sessionId, turn)) return undefined;
    noteRecheck(sessionId, false);
    const weakenings = [...new Set((review.status === "none" ? [] : review.decisions).flatMap((decision) => decision.security?.weakened ?? []))];
    const securityReview = securityReviewOf(review.status === "none" ? [] : review.decisions);
    return { reviewedCommit: stored.commit, ...(base ? { base } : {}), ...(weakenings.length ? { weakenings } : {}), ...(securityReview.length ? { securityReview } : {}) };
  };
  /** Set when a person accepted an earlier commit and this turn would ask again: whether that acceptance carries over. */
  let carry: { accepted?: string; why?: string; comparison: Comparison } | undefined;
  const ownerAdvice = (review.status === "none" ? [] : review.decisions).map(({ ownerName, decision, summary }) => ({ ownerName, decision, summary }));
  /** Why a question is asked beyond what `points` and the waiting entries say; an older one is closed only when an answered one gave the same. */
  const otherReason = (reason: string): { otherReason?: string } => {
    const agent = asksForPerson(turn.lastText ?? "") ? turn.lastText : "";
    const checks = isReviewable(inspection) && !timedOutThisTurn ? "" : plainChecks(inspection, timedOutThisTurn);
    const text = redactText([reason, agent, checks, profile.note, instructionNote].filter(Boolean).join("\n").trim());
    return text ? { otherReason: text } : {};
  };
  /** Work whose files cannot be told counts. */
  const touchesProtected = () => inspection.changedFiles === undefined || diffHardStopPaths([...(review.status === "none" ? [] : (review.files ?? [])), ...inspection.changedFiles]).length > 0;
  /** What accepting this work would publish that needs a person's yes; every question about it carries these. */
  let published: MustAskEffect[] = [];
  /** What else it does on the list, asked at the merge or before main: named in a question about a protected file. */
  let later: MustAskEffect[] = [];
  /** The agent's own request for a person: a hard stop, also where what an owner said is why the question is asked now. */
  const agentStops: HardStopCategory[] = agentRequestedPerson(turn) ? ["agent_requested"] : [];
  const request = agentStops.length ? requestOfMessage(turn.lastText ?? "") : undefined;
  const noteOf = (words: string | undefined) => (words ? `\n\n${whereItAsks(words)}What the agent said, which asks for a person:\n${quotedLines(words)}` : "");
  /** `fromPoints`: the reason only repeats what the owners said. */
  const askForDecision = async (reason: string, rule: string, more: string, fromPoints = false, mustAsk: MustAskEffect[] = published): Promise<FinishedWorkResult> => {
    const ruleId = agentStops.length && !rule.startsWith("hard_stop:") ? "hard_stop:agent_requested" : rule;
    // Also a report of leftovers beside an owner's question, which is no hard stop alone.
    const asks = ruleId === "hard_stop:agent_requested" ? requestOfMessage(turn.lastText ?? "") : request;
    const reviewed = await record();
    if (!reviewed) return moveOn();
    takeOverEarlier(sessionId, reviewed.reviewedCommit, points, review.status === "none" ? [] : review.decisions);
    const waiting = waitingEscalations(sessionId);
    // Why an earlier acceptance does not count, with only what changed since it; without a comparison, the usual text too.
    const shown = carry?.why ? [describeRefusal(carry), ...(carry.comparison.ok ? [] : [more])].filter(Boolean).join("\n\n") : more;
    const heldNote = getSessionById(sessionId)?.integrationState?.personMustAccept ? `\n\n${HELD_BEFORE}` : "";
    // Not only "protected files": what it changes on the list is named, although it is asked again later.
    const laterNote = touchesProtected() && later.length ? `\n\nIt also does this on the list of what you decide yourself, which is asked again at the merge or before main whatever you answer here:\n${[...new Set(later.map(({ what }) => redactText(what)))].map((what) => `- ${what}`).join("\n")}` : "";
    const text = `${reason}${heldNote}${laterNote}\n\n${plainChecks(inspection, timedOutThisTurn)}${shown ? `\n\n${shown}` : ""}${waiting.owners}${profile.note ? `\n\n${profile.note}` : ""}${instructionNote}`;
    // An answer settles everything the review left open, so everything is there to read. The agent's words come last, so
    // that a long message buries nothing an owner said and cannot stand in for it.
    const context = `${text}${unshownNote(text, review)}${waiting.session}${noteOf(asks)}`;
    const { item, created } = requestDecision({
      projectId,
      dedupeKey: `accept:${sessionId}:${turn.endedAt}`,
      title: mustAsk.length ? `Needs your yes (${MUST_ASK_ITEMS[mustAsk[0].item]}): ${title}` : `Review finished work: ${title}`,
      question: mustAsk.length ? "Accepting this finished work publishes its branch on GitHub, and it holds something you asked to decide yourself. Should it go ahead?" : "The agent says it has finished. Do you want to accept its work?",
      ...(mustAsk.length ? { mustAsk } : {}),
      context: mustAsk.length ? `${describeMustAsk(mustAsk)}\n\n${context}` : context,
      options: acceptOptions(),
      ruleId,
      link,
      action: { ...acceptAction, ...reviewed, ...waiting.action, points, ...otherReason(fromPoints ? "" : reason), ...(asks ? { agentAsked: true as const, request: asks } : {}) },
      // Every caller asks because something other than the policy holds the work: no answer is suggested.
      basis: { owners: ownerAdvice, reason }
    });
    if (!created) carryUnshown(sessionId, item, points);
    closeTakenOver(item, sessionId);
    log.info("finished work needs a decision (owner review)", { decisionId: item.id, created, rule: ruleId });
    return { action: "asked", sessionId, decisionId: item.id, created, inspection };
  };

  // Unfinished work goes back to its agent, a few times, before a person is asked: the answer was always "finish it"
  // (s-1302, s-1287, s-1315 on 2026-12-22). Nothing is accepted here. A person is still asked when nothing was saved,
  // when the agent asked for a person, or after maxFailures rounds. Under a policy where a person accepts all work,
  // unfinished work goes back too, but only within the spend budget.
  // The count is never reset for the session, so the bound holds across owner rounds and clean turns in between.
  // The same uncommitted files after a hand-back mean the agent could not or would not commit them: a person decides.
  const unfinished = unfinishedProblems(inspection);
  const dirtyKey = `unfinished_dirty:${sessionId}`;
  const dirtyNow = inspection.clean ? "" : [...inspection.dirtyFiles].sort().join("\n");
  const sameDirtyAgain = Boolean(dirtyNow) && readMetadataValue(dirtyKey) === dirtyNow;
  const roundOverBudget = overBudget || (unfinished.length > 0 && policy.rules.sessionAcceptance === "ask" && checkRetrySpend(policy.rules, projectId, sessionId).outcome === "ask");
  if (unfinished.length && !roundOverBudget && !asksForPerson(turn.lastText ?? "") && !sameDirtyAgain) {
    const limit = Math.min(MAX_UNFINISHED_HANDBACKS, policy.rules.escalation.maxFailures);
    if (failureCount("unfinished", sessionId) < limit) {
      forgetApproval(sessionId);
      const started = await (deps.startAgent ?? startAgentInBackground)({ sessionId, message: buildUnfinishedHandBackMessage(unfinished) });
      if (started.ok) {
        const attempts = recordFailure("unfinished", sessionId);
        writeMetadataValue(dirtyKey, dirtyNow);
        const reasons = unfinished.map((problem) => problem.split("\n")[0]);
        recordAutopilotEvent({ projectId, ruleId: "session_acceptance", kind: "automatic", summary: `Sent ${sessionId} back to finish its work (round ${attempts})`, outcome: reasons.join(" | "), refs: { sessionId } });
        log.info("unfinished work handed back", { attempts, reasons });
        return { action: "unfinished_handed_back", sessionId, reasons };
      }
      log.warn("could not hand unfinished work back to its session", { reason: started.reason });
    }
  }

  // What it does on the must-ask list is asked at the merge or at the door to main (B8, decision 0062), except what is out
  // once its branch is pushed, which accepting it does: a secret in the code, or a file that could not be read. Any
  // question from here on carries it, so only a person can accept; where nothing else asks, it is asked on its own.
  if (inspection.commitsAhead > 0) ({ published, later } = await mustAskBeforeAcceptance(getSessionById(sessionId)!, inspection, review, deps));
  profile = await checkDeveloperProfile(getSessionById(sessionId)!, inspection, deps);

  let ownerNote = "";
  let ownerDecisions: OwnerDecisionSummary[] = [];
  // Work that touches a protected file, or whose files cannot be told, is never carried: the merge into rf/integration
  // would hold it, with only "Send it back" or "Keep it out", unless a person accepted this very commit.
  const mayTouchProtected = touchesProtected();
  if (isReviewable(inspection) && review.status === "escalate" && !mayTouchProtected && !timedOutThisTurn) {
    carry = await weighAcceptance(getSessionById(sessionId)!, inspection, review, instructions.length > 0, turn.lastText ?? "", deps);
  }
  if (hasMovedOn(sessionId, turn)) return moveOn();
  const carried = Boolean(carry && !carry.why);
  if (isReviewable(inspection)) {
    if (review.status !== "none") {
      ownerNote = describeOwnerDecisions(review.decisions);
      ownerDecisions = review.decisions;
    }
    if (review.status === "changes_requested") {
      const escalated = escalationsOf(review.decisions);
      // The Quality Manager takes every change. When only it asks for changes, what the app itself would ask about without
      // it is asked at once (below). Another owner's escalation or missing review is put off by its requests as by any
      // owner's: by at most `maxFailures` rounds of requests, or one round for a missing review, and MAX_UNFINISHED_HANDBACKS
      // rounds of unfinished work (gap 77 in docs/security/threat-model.md).
      const onlyQuality = review.decisions.every((decision) => decision.decision !== "request_changes" || decision.reviewsEverything);
      const reasons = `${review.reasons.join("\n")}${ownerNote}`;
      // As the merge would: a protected file, or files that cannot be read, is not put off by a request for changes when
      // an owner asked for a person as well.
      if (escalated.length && mayTouchProtected) {
        const asked = escalated.map((decision) => `${decision.ownerName}: ${decision.summary}`).join("\n");
        return askForDecision(inspection.changedFiles === undefined ? UNREADABLE_FILES : PROTECTED_FILE, "hard_stop:policy_change", `${asked}\n${reasons}`);
      }
      // The agent asked for a person too: not sent back past two questions for one.
      if (escalated.length && asksForPerson(turn.lastText ?? "")) {
        return askForDecision("The agent said it needs a person, and so did the review.", "hard_stop:agent_requested", reasons);
      }
      // Not sent back past the same missing review twice, whoever asks for changes.
      if (missedAgain.length) {
        return askForDecision(`${missedAgain.map((decision) => decision.ownerName).join(" and ")} could not review this work, and a review was missing in the round before too, so nobody has looked at it for ${missedAgain.length === 1 ? "that owner" : "them"}.`, "owner_review", reasons, true);
      }
      if (onlyQuality) {
        // A protected file is not asked about here: it waits for the person's yes in the day's one question, at the merge
        // or before main (decision 0066), so the Quality Manager's requests go back first.
        if (inspection.commitsAhead > 0 && inspection.changedFiles === undefined && review.decisions.every((decision) => decision.reviewsEverything)) {
          return askForDecision(UNREADABLE_FILES, "hard_stop:policy_change", reasons);
        }
        if (instructions.length) return askForDecision(CHANGED_INSTRUCTIONS, "owner_review", reasons);
        const without = decideSessionAcceptance(policy.rules, inspection, { hardStops: agentStops });
        if (without.outcome !== "auto" || !autopilotActorUserId(projectId)) {
          return askForDecision(without.outcome === "auto" ? "The app has no user to publish the branch as." : without.reason, without.ruleId, reasons);
        }
      }
      // Requests go first; what another owner left for a person travels with them. It is stored before the agent starts,
      // so nothing that happens to the session loses it, and every later question shows it. So does the agent's own request.
      if (agentStops.length) carryAgentRequest(sessionId, turn.lastText!);
      const waiting = carryEscalations(sessionId, escalated);
      const sent = [...review.reasons, ...linesForAgent(waiting)];
      // What the owners' next review reads as asked for by the reviews (`previousRound`, lib/workflows/steps/delivery.ts).
      const reasonsSent = [...review.reasons, ...linesForReviews(waiting)];
      const attempts = recordFailure("owner_review", sessionId);
      if (attempts <= policy.rules.escalation.maxFailures && !overBudget) {
        forgetApproval(sessionId);
        const started = await (deps.startAgent ?? startAgentInBackground)({ sessionId, message: buildOwnerHandBackMessage(sent) });
        if (started.ok) {
          recordAutopilotEvent({ projectId, ruleId: "owner_review", kind: "automatic", summary: `Sent ${sessionId} back to the owners' requested changes`, outcome: reasonsSent.join(" | "), refs: { sessionId } });
          return { action: "owner_changes_requested", sessionId, reasons: reasonsSent };
        }
        log.warn("could not hand work back to its session", { reason: started.reason });
      }
      return await askForDecision(
        `The owners asked for changes ${attempts} time${attempts === 1 ? "" : "s"} and the work is not there yet, or the agent could not be restarted.`,
        "owner_review",
        `${review.reasons.join("\n")}${ownerNote}`,
        true
      );
    }
    if (review.status === "escalate" && !carried) {
      // A marked reversal must not turn a protected-file question into an ordinary owner question.
      if (review.decisions.some((decision) => decision.reversal) && mayTouchProtected) {
        const why = inspection.changedFiles === undefined ? UNREADABLE_FILES : PROTECTED_FILE;
        return await askForDecision(why, "hard_stop:policy_change", `${review.summary}\n${review.recommendation}${ownerNote}`);
      }
      return await askForDecision(review.summary, "owner_review", `${review.recommendation}${ownerNote}`, true);
    }
    clearFailures("owner_review", sessionId);
  }
  // A protected file no longer asks here (decision 0066): the merge finds it, from the merged files themselves, and it
  // waits for the person's own yes in the day's one question, held at the merge where it takes effect there and otherwise
  // before main (lib/must-ask/protected.ts). Before, s-1272 changed lib/autonomy/policy.ts and was accepted without a
  // person (2026-12-22) because only the owners' file list was looked at; the merge reads every file of the merge.
  // A review by the Quality Manager alone counts as none here: it takes every change, so it does not show that an owner
  // of the changed files looked.
  const noAreaReview = review.status === "none" || review.decisions.every((decision) => decision.reviewsEverything);
  if (mayHaveCommits(inspection) && inspection.changedFiles === undefined && noAreaReview) {
    return await askForDecision(UNREADABLE_FILES, "hard_stop:policy_change", ownerNote);
  }

  if (instructions.length) {
    return await askForDecision(CHANGED_INSTRUCTIONS, "owner_review", ownerNote);
  }

  // "Send it back" promised a person the decision: without this an automatic acceptance could combine the reworked work.
  if (getSessionById(sessionId)?.integrationState?.personMustAccept && mayHaveCommits(inspection)) {
    return await askForDecision("This work was sent back after the review of the merge, so a person accepts it.", "owner_review", ownerNote);
  }

  const gate = decideSessionAcceptance(policy.rules, inspection, { hardStops: agentStops });
  const actor = autopilotActorUserId(projectId);

  // Whatever the owners say now: an earlier "ask a person" is asked, not settled by a later approval.
  if (gate.outcome === "auto" && carriedEscalations(sessionId).length) {
    const why = carriedEscalations(sessionId).some((entry) => entry.ownerId !== "app" && entry.ownerId !== "agent")
      ? "An owner asked for a person in an earlier round. The work went back for other requests first, and the question is now yours."
      : "A person was asked for in an earlier round, and no person has answered. The question is now yours.";
    return await askForDecision(why, "owner_review", ownerNote, true);
  }

  if (gate.outcome === "auto" && actor && timedOutThisTurn) {
    return await askForDecision("A check of this work timed out before, so the app does not accept it on its own.", "session_acceptance", ownerNote);
  }

  // Before a carried acceptance is listed and before anything completes.
  const sameCommit = review.status === "none" || judgedTheCheckedCommit(review.decisions, inspection.commit);
  if (gate.outcome === "auto" && actor && !sameCommit) {
    return await askForDecision(OTHER_COMMIT, "owner_review", ownerNote);
  }

  // The developer profile only acts where the work would otherwise be accepted, so it puts off no other question: what it
  // does not meet goes back to the agent, counted with the unfinished work (never reset for the session), or to a person.
  if (gate.outcome === "auto" && actor && profile.unreadable) {
    return await askForDecision("The app could not check this work against the developer profile, so it cannot accept it on its own.", "developer_profile", ownerNote);
  }
  if (gate.outcome === "auto" && actor && profile.unmet.length) {
    const limit = Math.min(MAX_UNFINISHED_HANDBACKS, policy.rules.escalation.maxFailures);
    if (!overBudget && !asksForPerson(turn.lastText ?? "") && failureCount("unfinished", sessionId) < limit) {
      forgetApproval(sessionId);
      const started = await (deps.startAgent ?? startAgentInBackground)({ sessionId, message: buildProfileHandBackMessage(profile.unmet) });
      if (started.ok) {
        const attempts = recordFailure("unfinished", sessionId);
        const reasons = profile.unmet.map(describeProfileItem);
        recordAutopilotEvent({ projectId, ruleId: "developer_profile", kind: "automatic", summary: `Sent ${sessionId} back to meet the developer profile (round ${attempts})`, outcome: reasons.join(" | "), refs: { sessionId } });
        log.info("work handed back for the developer profile", { attempts, items: reasons.length });
        return { action: "unfinished_handed_back", sessionId, reasons };
      }
      log.warn("could not hand work back for the developer profile", { reason: started.reason });
    }
    return await askForDecision(
      "The work does not meet the developer profile, and the app has not sent it back (it was sent back often enough already, the budget does not allow it, the agent asked for a person, or it could not be restarted). Accept it only if you want it as it is; otherwise ask the agent to keep going, or stop it.",
      "developer_profile",
      ownerNote
    );
  }

  if (gate.outcome === "auto" && actor && published.length) {
    return await askForDecision("It holds something that is out as soon as its branch is pushed to GitHub, which accepting it does.", mustAskRule(published), ownerNote);
  }
  if (gate.outcome === "auto" && actor) {
    // The branch is what gets published: it must still be where it was compared.
    if (carried && carry!.comparison.ok && !(await stillAt(getSessionById(sessionId)!, carry!.comparison.head, deps.runner ?? defaultCheckoutRunner))) {
      carry = { ...carry!, why: "the branch moved after it was compared" };
      return await askForDecision("The work changed while the app was checking it.", "owner_review", ownerNote);
    }
    if (!(await record())) return moveOn();
    // Listed before the session completes, so nothing is carried without being listed.
    if (carried && carry!.comparison.ok) {
      const { accepted, head, base, expectedTree, headTree, tests, renumbered } = carry!.comparison;
      recordCarriedAcceptance({ projectId, sessionId, accepted, head, base, expectedTree, headTree, tests, renumbered });
    }
    transitionSession(sessionId, "completed", { actorUserId: actor });
    recordAutopilotEvent({
      projectId,
      ruleId: gate.ruleId,
      kind: "automatic",
      summary: `Accepted finished work: ${title}`,
      outcome: `${inspection.commitsAhead} commit${inspection.commitsAhead === 1 ? "" : "s"} on ${inspection.branch}; type check${inspection.lint === "passed" ? ", lint check" : ""} and tests passed. Branch published for review.`,
      refs: { sessionId }
    });
    log.info("finished work accepted automatically", { branch: inspection.branch, commits: inspection.commitsAhead });
    recordMergeDeployDecisions(sessionId);
    // A carried acceptance covers what the app turned into a question on Security's own approval.
    const logged = carried ? ownerDecisions.map((decision) => (decision.security?.ownAnswer === "approve" ? { ...decision, decision: "approve" as const } : decision)) : ownerDecisions;
    recordSecurityChanges(sessionId, logged, { gitMode: deps.gitMode });
    return { action: "accepted", sessionId, gate, inspection };
  }

  const repeated = failureCount("checks", sessionId);
  // Where only time limits stopped this turn's checks, the warning stays and says so.
  const failed = inspection.timedOut && !checkReallyFailed(inspection) ? "failed (timed out)" : "have failed";
  const escalation =
    repeated >= policy.rules.escalation.maxFailures
      ? `\n\nThe checks ${failed} ${repeated} times in a row for this work, so the app is not trying again by itself.`
      : "";
  const reviewed = await record();
  if (!reviewed) return moveOn();
  takeOverEarlier(sessionId, reviewed.reviewedCommit, points, review.status === "none" ? [] : review.decisions);
  const waiting = waitingEscalations(sessionId);
  // Nothing was saved and nothing is left over: the agent may have found the task already done.
  const nothingSaved = !mayHaveCommits(inspection) && inspection.clean;
  let reason = gate.outcome === "auto" ? "The app has no user to publish the branch as, so it cannot accept this on its own." : gate.reason;
  for (const name of inspection.timedOut ?? []) {
    const label = CHECK_LABEL[name].toLowerCase();
    reason = reason.replace(`${label} failed`, `${label} timed out`);
  }
  // A timed-out check's output is only the timeout report, which the list of checks already holds.
  const printed = (name: CheckName, output: string | undefined) => Boolean(output) && inspection[name] === "failed" && !inspection.timedOut?.includes(name);
  const text = `${reason}\n\n${plainChecks(inspection, timedOutThisTurn)}${printed("typecheck", inspection.typecheckOutput) ? `\n\nType check output:\n${inspection.typecheckOutput}` : ""}${
      printed("tests", inspection.testsOutput) ? `\n\nTest output:\n${inspection.testsOutput}` : ""
    }${printed("lint", inspection.lintOutput) ? `\n\nLint output:\n${inspection.lintOutput}` : ""}${escalation}${ownerNote}${waiting.owners}${profile.note ? `\n\n${profile.note}` : ""}`;
  const { item, created } = requestDecision({
    projectId,
    dedupeKey: `accept:${sessionId}:${turn.endedAt}`,
    // What accepting it publishes with its branch and no person said yes to: only a person may accept it then.
    title: published.length ? `Needs your yes (${MUST_ASK_ITEMS[published[0].item]}): ${title}` : `Review finished work: ${title}`,
    question: "The agent says it has finished. Do you want to accept its work?",
    ...(published.length ? { mustAsk: published } : {}),
    context: `${published.length ? `${describeMustAsk(published)}\n\n` : ""}${text}${unshownNote(text, review)}${waiting.session}${noteOf(request)}`,
    options: acceptOptions(nothingSaved),
    ruleId: gate.ruleId,
    link,
    severity: checksFailed(inspection) ? "warning" : "info",
    action: {
      type: "accept_work",
      sessionId,
      ...reviewed,
      ...waiting.action,
      points,
      // Any answer about the same commit is the one a policy of "ask" wants.
      ...otherReason(gate.ruleId === "session_acceptance" && policy.rules.sessionAcceptance === "ask" ? "" : reason),
      ...(request ? { agentAsked: true as const, request } : {})
    },
    basis: {
      owners: ownerAdvice,
      // Only when the policy alone asks: the work passed, every owner saw all of it, and nothing else holds it.
      nothingBlocks:
        gate.ruleId === "session_acceptance" &&
        policy.rules.sessionAcceptance === "ask" &&
        Boolean(actor) &&
        isReviewable(inspection) &&
        inspection.changedFiles !== undefined &&
        !timedOutThisTurn &&
        !profile.unreadable &&
        !profile.unmet.length &&
        !asksForPerson(turn.lastText ?? "") &&
        !waiting.note &&
        // Absent when the owners did not judge the commit the checks ran on.
        Boolean(reviewed.reviewedCommit) &&
        sameCommit &&
        review.status === "approved" &&
        review.decisions.every((decision) => !decision.unseen?.length),
      reason
    }
  });
  if (!created) carryUnshown(sessionId, item, points);
  closeTakenOver(item, sessionId);
  log.info("finished work needs a decision", { decisionId: item.id, created, rule: gate.ruleId });
  return { action: "asked", sessionId, decisionId: item.id, created, gate, inspection };
}

/**
 * What on the must-ask list this work does that is out as soon as its branch is pushed (`takesEffectWhenPushed`), with no
 * person's yes: it is asked now, before the work can be accepted. Everything else is asked at the merge or at the door
 * to main. The owners may also settle a change to an approval rule here, on the commit they judged (decision 0057,
 * settle.ts); that counts once they settle it again on the exact merge. Measured on the commit the checks ran on; any
 * other counts as a change that cannot be read.
 */
async function mustAskBeforeAcceptance(session: Session, inspection: CheckoutInspection, review: OwnerGateResult, deps: FinishedWorkDeps): Promise<{ published: MustAskEffect[]; later: MustAskEffect[] }> {
  const runner = deps.runner ?? defaultCheckoutRunner;
  let judged = review.status === "none" ? undefined : review.judged;
  try {
    judged ??= await readJudgedChange(session.id, runner);
  } catch (error) {
    logger.warn("could not tell which commits finished work consists of", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
  }
  const git = (args: string[]) => runner({ projectId: session.projectId, cwd: sessionWorkingDirectory(session), command: "git", args, timeoutMs: GIT_TIMEOUT_MS, maxStdoutBytes: MAX_READ_BYTES });
  const change = judged && judged.commit === inspection.commit ? { from: judged.from, to: judged.commit } : undefined;
  const { effects, open: mustAsk } = await mustAskOfChange(session, git, change);
  // What a push of exactly this commit would publish, before any yes: every push reads it (lib/must-ask/publish.ts).
  if (change) recordPublishCheck(session.id, { commit: change.to, from: change.from, effects });
  if (mustAsk.length && change && review.status === "approved") {
    try {
      const question = await settleQuestion(session, git, change);
      if (question) leftForOwner({ session, mustAsk, question, owners: ownersToSettle(session.projectId, question.files), decisions: review.decisions, where: "Finished work" });
    } catch (error) {
      logger.warn("could not let the owners settle a change to an approval rule", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    }
  }
  // A person's yes has taken an effect out already; the owners settle none of these (settle.ts settles places only).
  return { published: mustAsk.filter((effect) => takesEffectWhenPushed(effect)), later: mustAsk.filter((effect) => !takesEffectWhenPushed(effect)) };
}

/** Whether an earlier acceptance of this session counts for this turn's commit; undefined when there is none. */
async function weighAcceptance(session: Session, inspection: CheckoutInspection, review: OwnerGateResult, instructionsWaiting: boolean, lastText: string, deps: FinishedWorkDeps) {
  const acceptance = latestAcceptance(session);
  if (!acceptance) return undefined;
  const comparison = await compareWithAcceptance({ session, accepted: acceptance.commit, head: inspection.commit, runner: deps.runner ?? defaultCheckoutRunner, mode: deps.gitMode });
  const why = refusalToCarry({
    acceptance,
    comparison,
    checksPassed: isReviewable(inspection),
    heldByPerson: Boolean(session.integrationState?.personMustAccept || session.integrationState?.reacceptanceRequired),
    reviews: (review.status === "none" ? [] : review.decisions).map(({ ownerName, decision, hardStops, security }) => ({ ownerName, decision, hardStops, security })),
    agentAskedForPerson: asksForPerson(lastText),
    instructionsWaiting
  });
  return { accepted: acceptance.commit, why, comparison };
}

function describeRefusal({ accepted, why, comparison }: { accepted?: string; why?: string; comparison: Comparison }): string {
  const heading = `Not carried over from your acceptance${accepted ? ` of ${accepted.slice(0, 12)}` : ""}: ${why}.`;
  if (!comparison.ok) return heading;
  const changed = comparison.delta ? `${quote(comparison.delta)}${comparison.deltaCut ? "\n…[cut: read the rest on the session's branch]" : ""}` : "(nothing differs)";
  return `${heading}\nWhat changed since, compared with that commit merged with ${INTEGRATION_BRANCH}:\n${changed}`;
}

/** Every owner was shown exactly the commit the checks ran on. A commit missing on either side is not a match. */
function judgedTheCheckedCommit(decisions: readonly OwnerDecisionSummary[], commit: string | undefined): boolean {
  return Boolean(commit) && decisions.every((decision) => decision.judgedCommit === commit);
}

/**
 * The approval record of finished work (`SessionReviewRecord`). Nothing is recorded for unsaved or absent work, or when
 * the owners' reviews did not all judge one commit.
 */
async function reviewRecordOf(sessionId: string, inspection: CheckoutInspection, review: OwnerGateResult, deps: FinishedWorkDeps): Promise<SessionReviewRecord | undefined> {
  if (inspection.commitsAhead <= 0 || !inspection.clean) return undefined;
  const decisions = review.status === "none" ? [] : review.decisions;
  let judged = review.status === "none" ? undefined : review.judged;
  if (!decisions.length) {
    try {
      judged = await readJudgedChange(sessionId, deps.runner ?? defaultCheckoutRunner);
    } catch (error) {
      logger.warn("could not record what finished work was judged", { sessionId, error: serializeError(error) });
    }
  }
  // A commit made since the checks was not checked, and its files were not looked at for protected ones.
  if (!judged || judged.commit !== inspection.commit) return undefined;
  // An approval of a change the owner was not shown in full does not spare the review at integration.
  const ownersApproved = isReviewable(inspection) && review.status === "approved" && decisions.length > 0 && judgedTheCheckedCommit(decisions, inspection.commit) && decisions.every((decision) => decision.decision === "approve" && !decision.unseen?.length);
  const approvedBy = isReviewable(inspection) ? decisions.filter((decision) => decision.decision === "approve" && !decision.unseen?.length && decision.judgedCommit === inspection.commit).map((decision) => decision.ownerId) : [];
  // Reviews made in an earlier way were run again before this (`evaluateDeliveryTurn`, lib/workflows/delivery.ts).
  const ownerViews = decisions.map((decision) => ownerViewOf(decision, judged!.commit));
  return { ...judged, method: REVIEW_METHOD, ownersApproved, ownerIds: ownersApproved ? decisions.map((decision) => decision.ownerId) : [], ...(approvedBy.length ? { approvedBy } : {}), ...(ownerViews.length ? { ownerViews } : {}), personAccepted: false };
}

/** How long an owner's words may be where they are kept for the day's question. */
export const OWNER_VIEW_CHARS = 600;

/** What an owner said about a commit, kept for the day's question: redacted and cut short, never trusted as the app's words. */
export function ownerViewOf(decision: OwnerDecisionSummary, commit: string): OwnerView {
  const short = (text: string | undefined) => {
    const one = redactText(text ?? "").replace(/\s+/g, " ").trim();
    return one.length > OWNER_VIEW_CHARS ? `${one.slice(0, OWNER_VIEW_CHARS - 1)}…` : one;
  };
  const reason = decision.decision === "approve" ? undefined : short(decision.reasons?.[0] ?? decision.summary);
  return {
    ownerName: short(decision.ownerName).slice(0, 80),
    decision: decision.decision,
    ...(decision.security ? { security: true as const } : {}),
    summary: short(decision.summary),
    ...(reason ? { reason } : {}),
    ...(decision.files?.length ? { files: decision.files.slice(0, 50) } : {}),
    ...(decision.judgedCommit === commit ? {} : { otherCommit: true as const }),
    ...(decision.unseen?.length ? { notAllShown: true as const } : {}),
    // A protection said to get weaker, or which it could not tell: the gate's own mark, a loosening the work did not name,
    // or a verdict on a security document other than "does not weaken".
    ...(decision.weakens?.length || decision.unnamedLoosenings?.length || decision.weakeningVerdicts?.some(({ verdict }) => verdict !== "does_not_weaken") ? { weakens: true as const } : {})
  };
}

const PROTECTED_FILE = "This work changes something only you may allow (how the app decides what it may do on its own and when it asks you, the security rules, the list of what agents must never do on this computer, an approved screen design, or how work is combined), and an owner asked for you as well. Whatever you answer here, that change is asked again in the day's one question before it takes effect.";
const HELD_BEFORE = "The app held this work, or sent it back, once before when it tried to combine it, so only a person can accept it now. If you accept it, the owners look at the combined result again before it is combined.";
const UNREADABLE_FILES = "The app could not read which files this work changes, so it cannot tell whether it changes a protected file.";
const OTHER_COMMIT = "The app cannot tell that every owner reviewed the commit the checks ran on, so it cannot accept this work on its own.";
const CHANGED_INSTRUCTIONS = "This work changes the instructions planners and builders follow in a way that needs a person.";

function acceptOptions(nothingSaved = false) {
  return [
    nothingSaved
      ? { ...APPROVE_OPTION, id: "accept", label: "Already done", description: "There is nothing to change: mark the session and its tasks completed. No work is lost, because none was saved." }
      : { ...APPROVE_OPTION, id: "accept", label: "Accept the work", description: "Mark the session completed and publish its branch for review. Nothing is merged." },
    { id: "keep_going", label: "Ask the agent to keep going", description: "Send your note to the agent so it carries on.", needsText: true },
    { id: "stop", label: "Stop this work", description: "Mark the session as failed. Nothing is published." }
  ];
}

/** Merge and deploy are stored and recorded only: the app does not do either yet. */
function recordMergeDeployDecisions(sessionId: string): void {
  const session = getSessionById(sessionId);
  if (!session) {
    return;
  }
  const rules = loadPolicy(session.projectId).rules;
  for (const [label, value] of [
    ["merge to the main branch", rules.mergeToDefaultBranch],
    ["deploy", rules.deploy]
  ] as const) {
    recordAutopilotEvent({
      projectId: session.projectId,
      ruleId: label.startsWith("merge") ? "merge_to_default_branch" : "deploy",
      kind: "recorded",
      summary: `Policy for ${label} is "${value}" for ${sessionId}`,
      outcome: "Recorded only: the app does not merge or deploy yet.",
      refs: { sessionId }
    });
  }
}

/** Evaluates every executing session whose agent is idle and has not been looked at for its current turn. */
export async function scanFinishedSessions(deps: FinishedWorkDeps = {}): Promise<FinishedWorkResult[]> {
  const results: FinishedWorkResult[] = [];
  const { listAllProjects } = await import("@/lib/mock-db");
  for (const project of listAllProjects()) {
    for (const session of listSessionsForProject(project.id)) {
      if (session.status !== "executing" || session.agentTurn?.state !== "idle" || session.agentTurn.subtype !== "success") {
        continue;
      }
      const result = await evaluateFinishedSession(session.id, deps).catch((error) => {
        logger.error("finished-work evaluation failed", { projectId: project.id, sessionId: session.id, error: serializeError(error) });
        return { action: "skipped", reason: "error" } as FinishedWorkResult;
      });
      results.push(result);
    }
  }
  return results;
}

