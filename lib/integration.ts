import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { isUpdateQuiesced } from "@/lib/host-updater/quiesce";
import { type CheckName, whileCheckRuns } from "@/lib/check-activity";
import { carryEscalations, linesForAgent, linesForReviews } from "@/lib/autonomy/carried-escalations";
import { latestQuestion } from "@/lib/autonomy/decision-keys";
import { reopenQuestion, requestDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import { MERGED_BY_HAND } from "@/lib/autonomy/who-accepted";
import { checkRetrySpend } from "@/lib/autonomy/guards";
import { checkTimeoutMessage, defaultCheckoutRunner, ownerViewOf, summarizeCheckOutput } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { autopilotActorUserId, loadPolicy } from "@/lib/autonomy/policy-store";
import { enqueueBackgroundJob } from "@/lib/claude/background-jobs";
import { emitDispatchEvent } from "@/lib/dispatch/events";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { findMergeOverrides, isOnGitHub, pushSessionBranch, resolveGitMode, runGit } from "@/lib/git-runtime";
import { forgetOwnerAnswers, holdForUnanswered, reasonsBeforeOwners, reviewMergedChange } from "@/lib/integration-review";
import type { ReasonsBeforeOwners } from "@/lib/integration-review";
import { appWrittenChanges, appWrittenHandBack } from "@/lib/records/app-written";
import { changedFiles, startRecords } from "@/lib/records/write";
import type { MergeFacts } from "@/lib/records/entry";
import type { MergeReview } from "@/lib/integration-review";
import { raiseHeldFilesDecision } from "@/lib/held-files-decision";
import type { GitRuntimeMode, MergeOverrides } from "@/lib/git-runtime";
import { PUSH_BRANCH_MOVED } from "@/lib/git-network";
import { integrationHoldPath, projectCheckoutPaths } from "@/lib/git-worktrees";
import { buildHandBackMessage, conflictFileLines, getProjectIntegrationState, isCommitId, isSavedMove, INTEGRATION_BRANCH, integrationWorktreePath, saveProjectIntegrationState } from "@/lib/integration-state";
import type { HandBackKind } from "@/lib/integration-state";
export { buildHandBackMessage, integrationWorktreePath } from "@/lib/integration-state";
import { additionsOnlyFile, isMergeableText, resolveAdditionsOnly } from "@/lib/integration-additions";
import { numberCollisionDetail, numberCollisions } from "@/lib/integration-numbers";
import { cleanFileList, handBackBranch, NO_HANDBACK_INFO, refreshHandBack } from "@/lib/integration-handback";
import { cleanRepositoryText } from "@/lib/plan-drift";
import { getLogger, serializeError } from "@/lib/logging/logger";
import type { MustAskEffect } from "@/lib/must-ask/effects";
import { describeMustAsk, heldAgain, keptHolds, mustAskRule, openMustAsk, takesEffectAtMerge } from "@/lib/must-ask/gate";
import { answeredByNoYes, boundReasons, carriesRefused, holdReason, holdReasonKind, isHoldReason, isUnchecked, ownerMissing, notCombined, refusedCarried, refusedCarryDetail, shownAlready, UNCHECKED_ASK_AFTER } from "@/lib/must-ask/hold-reasons";
import { carriedYes, mergeYeses } from "@/lib/must-ask/spent";
import type { CarryCheck } from "@/lib/must-ask/spent";
import { applyRequestedReverts, askUndo, refusedUndoWaits, carryOutAnswers, clearingUndos, endedWorkIn, hasRequestedReverts, hasUnfinishedAnswers, heldNoFor, heldWorkIn, joinedByAllowedIn, KEPT_OUT, keptNo, mainOnGitHub, markKeptNo, NOTHING_TO_UNDO, OWNERS_WAIT_DAYS, PART_STAYS_OUT, sentBackNotDone, STOPPED, openNoIn, REDO_SAID, redoWithout, surelyContains, undoForNo, undoRefusedOnLine, yesEndsNoes } from "@/lib/must-ask/main-door";
import type { HeldAbout } from "@/lib/must-ask/main-door";
import { claimNo, endNo, newerNo, readHeldNoes, readRefused, updateNo, writeNo } from "@/lib/must-ask/held-noes";
import type { HeldNo } from "@/lib/must-ask/held-noes";
import type { KeptMove } from "@/lib/must-ask/main-door";
import { leftForOwner, settleQuestion } from "@/lib/must-ask/settle";
import { MUST_ASK_ITEMS } from "@/lib/must-ask/items";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { hasPackageScript } from "@/lib/package-scripts";
import type { OwnerRunDeps } from "@/lib/playbooks/owner-run";
import { ownersToSettle } from "@/lib/playbooks/owner-review";
import { redactText } from "@/lib/playbooks/text";
import { CONTINUE_FAILED_OUTCOME, NOT_FINISHED_START } from "@/lib/session-status";
import {
  createAttentionItem,
  getAttentionItem,
  getGithubAuthorization,
  getParentRepositoryByProjectId,
  getProjectMaxParallelSessions,
  getSessionById,
  getSystemSettings,
  inTransaction,
  inWriteTransaction,
  listAllProjects,
  listAttentionItems,
  listSessionsForProject,
  patchSession,
  transitionSessionStatus,
  integrationHeadKey,
  integrationIntentKey,
  integrationKeptIntentsKey,
  readMetadataValue,
  writeMetadataValue
} from "@/lib/mock-db";
import type { OwnerDecisionSummary } from "@/lib/playbooks/owner-review";
import type { AttentionItem, IntegrationBranchState, IntegrationState, MergeOwners, Session } from "@/lib/types";
import { emitWorkflowSignal } from "@/lib/workflows/signals";

const logger = getLogger("integration");

/** Hand-backs (conflict or failing checks) a session gets before the app asks a person. */
export const MAX_INTEGRATION_RETRIES = 3;
const GIT_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const TYPECHECK_TIMEOUT_MS = 5 * 60_000;
// The whole suite: about 10 minutes on a quiet host, 15 or more on a busy one (other programs, and sessions running
// their own tests). A run past this limit counts as failed; 10 minutes failed three merges on 2026-12-23 (operator).
const TEST_TIMEOUT_MS = 30 * 60_000;
const LINT_TIMEOUT_MS = 5 * 60_000;
const MAX_NAMED_OVERRIDES = 10;
/** Room for the file names in one audit entry, whose text is cut at 500 characters. */
const AUDIT_NAMES_CHARS = 400;
const onCommandLine = (settings: string[]) => settings.flatMap((setting) => ["-c", setting]);
/**
 * For every git command of the integration worker: history is read from the commits themselves (no replacement refs,
 * commit-graph or multi-pack index, all of which an agent can write), and no config makes a command run a signature
 * program or fail on a missing order file.
 */
const TRUE_HISTORY_CONFIG = onCommandLine([
  "core.useReplaceRefs=false",
  "core.commitGraph=false",
  "core.multiPackIndex=false",
  "log.showSignature=false",
  "diff.orderFile=/dev/null",
  // `merge` would otherwise run garbage collection, which can run a program the config names.
  "maintenance.auto=false",
  "gc.auto=0"
]);

/**
 * The git the app's record writer reads and writes with (lib/records/write.ts): the integration checkout's git without
 * replace refs, commit-graph or grafts (`GIT_GRAFT_FILE=/dev/null`), so which entries landed and what came in by hand are
 * read from the commits themselves. A shallow file has no such switch; the merge looks for one again before writing.
 * Every command may print up to `MAX_READ_BYTES` (Node's own limit of 1 MiB stopped the log from being read once it grew
 * past it); a log part stays far below that (`LOG_PART_BYTES`).
 */
export function recordsGit(projectId: string, cwd: string, mode?: GitRuntimeMode): (args: string[], input?: string) => string | undefined {
  return (args, input) => {
    const result = runGit({ projectId, cwd, args: [...TRUE_HISTORY_CONFIG, ...args], input, mode, env: { GIT_GRAFT_FILE: "/dev/null" }, maxOutputBytes: MAX_READ_BYTES });
    return result.ok ? result.value.stdout : undefined;
  };
}

/**
 * The merge's settings that decide how files combine, given on the command line so that config an agent can write does
 * not. What a command-line value cannot replace (drivers, merge options) is refused first (`findMergeOverrides`).
 */
export const PINNED_MERGE_CONFIG = onCommandLine([
  "rerere.enabled=false", // a recorded resolution would settle a conflict with text from neither side
  "merge.default=text",
  "merge.renormalize=false",
  "merge.renames=true",
  "merge.renameLimit=7000",
  "merge.directoryRenames=conflict",
  "diff.algorithm=histogram",
  "core.attributesFile=/dev/null"
]);

export interface IntegrationDeps {
  runner?: CheckoutRunner;
  startAgent?: typeof startAgentInBackground;
  push?: typeof pushSessionBranch;
  mode?: GitRuntimeMode;
  hasScript?: (cwd: string, name: string) => boolean;
  /** Fakes for the owners' review of a merge. */
  owner?: OwnerRunDeps;
  /** Tests only: stands in for the app stopping at that point of a merge (it throws there). */
  interrupt?: (at: IntegrationStop) => void;
}

/** Integration is for projects that run sessions in parallel: with a limit of one there is nothing to reconcile. */
export function integrationEnabled(projectId: string): boolean {
  return getProjectMaxParallelSessions(projectId) > 1;
}

/**
 * `earlierMerges` of the next state: the earlier ones, and the merge the app made that is recorded now (`mergeMadeByApp`)
 * when the next state leaves it (another status, or another merge). Never shortened.
 */
function earlierMerges(previous: IntegrationState | undefined, next: Partial<IntegrationState> & Pick<IntegrationState, "status">): Pick<IntegrationState, "earlierMerges"> {
  const recorded = previous?.status === "merged" && previous.mergeMadeByApp === true && previous.mergedCommit ? previous.mergedCommit : undefined;
  const left = recorded && (next.status !== "merged" || ("mergedCommit" in next && next.mergedCommit !== recorded)) ? [recorded] : [];
  const list = [...new Set([...(previous?.earlierMerges ?? []), ...left])];
  return list.length ? { earlierMerges: list } : {};
}

function setState(session: Session, patch: Partial<IntegrationState> & Pick<IntegrationState, "status">): Session | undefined {
  const previous = getSessionById(session.id)?.integrationState;
  const now = new Date().toISOString();
  emitWorkflowSignal({ kind: "session_changed", projectId: session.projectId, sessionId: session.id });
  return patchSession(session.id, {
    integrationState: {
      attempts: previous?.attempts ?? 0,
      queuedAt: previous?.queuedAt ?? now,
      ...previous,
      ...patch,
      ...earlierMerges(previous, patch),
      updatedAt: now
    }
  });
}

/** Only projects that run sessions in parallel integrate, and only sessions with a branch name are queued. */
function canBeQueued(session: Session): boolean {
  return integrationEnabled(session.projectId) && Boolean(session.worktreePath || session.branchName || session.branchPush?.branch);
}

/** Whether a person may queue the session again: it was accepted and the app stopped trying. */
export function canRetryIntegration(session: Session): boolean {
  return session.status === "completed" && session.integrationState?.status === "escalated" && canBeQueued(session);
}

/**
 * An accepted session's branch joins the integration queue (in acceptance order). The retry count survives a hand-back,
 * so a branch that keeps failing is escalated instead of looping. `resetAttempts` is a person's retry: the count starts
 * again in the same write that queues the session, and its later hand-backs are held to the spend budget (`handBack`).
 * `mode` is for tests, as `IntegrationDeps.mode`.
 */
/** How far ahead of the rest a merge a person allowed is queued, so that it goes first and other work does not change its result. */
const FRONT_OF_QUEUE_MS = 100 * 365 * 86_400_000;

export function enqueueIntegration(sessionId: string, options: { resetAttempts?: boolean; mode?: GitRuntimeMode; /** A person allowed it: it goes before the rest, in the order allowed. */ front?: boolean } = {}): boolean {
  const found = getSessionById(sessionId);
  if (!found || !canBeQueued(found)) {
    return false;
  }
  // A move the app made before it stopped is settled first: once queued again, its try is over and it can no longer be
  // recorded as the session's. Never while a run of this process is under way, whose try it may be.
  if (!running.has(found.projectId)) resumeInterruptedMerge(found.projectId, { mode: options.mode });
  const session = getSessionById(sessionId) ?? found;
  const now = new Date().toISOString();
  const queuedAt = options.front ? new Date(Date.now() - FRONT_OF_QUEUE_MS).toISOString() : now;
  const attempts = options.resetAttempts ? 0 : (session.integrationState?.attempts ?? 0);
  const retried = options.resetAttempts || session.integrationState?.retried;
  const { reviewRequests, personMustAccept, reacceptanceRequired, mustAskHeld, heldSince, unchecked, mergeOwners } = session.integrationState ?? {};
  // The hold stays: a person's yes to it counts for exactly its commit and merge result (lib/must-ask/spent.ts).
  patchSession(sessionId, { integrationState: { status: "queued", attempts, queuedAt, updatedAt: now, ...(retried ? { retried: true } : {}), ...(reviewRequests ? { reviewRequests } : {}), ...(personMustAccept ? { personMustAccept } : {}), ...(reacceptanceRequired ? { reacceptanceRequired } : {}), ...(mustAskHeld ? { mustAskHeld } : {}), ...(heldSince ? { heldSince } : {}), ...(unchecked ? { unchecked } : {}), ...(mergeOwners ? { mergeOwners } : {}), ...keptHolds(session.integrationState), ...earlierMerges(session.integrationState, { status: "queued" }) } });
  refreshBranchState(session.projectId);
  logger.info("session queued for integration", { projectId: session.projectId, sessionId, attempts });
  scheduleIntegration(session.projectId);
  return true;
}

/** The project's checks, in order, run on every merge and on an undo that takes out more than a refused step. */
const INTEGRATION_CHECKS: ReadonlyArray<{ label: string; script: string; args: string[]; timeoutMs: number }> = [
  { label: "type check", script: "typecheck", args: ["run", "typecheck"], timeoutMs: TYPECHECK_TIMEOUT_MS },
  { label: "tests", script: "test", args: ["test"], timeoutMs: TEST_TIMEOUT_MS },
  { label: "lint check", script: "lint", args: ["run", "lint"], timeoutMs: LINT_TIMEOUT_MS }
];

/**
 * The project's checks on an undo commit that takes out more than a refused step (decision 0066, "One rule for every
 * no"; `undoRefusal`, lib/must-ask/main-door.ts), in the integration worktree, before rf/integration moves: true where
 * every check passed, false where one reported failures, undefined where they could not be run (the install failed, a
 * check ran out of time or was killed; tried again after a wait, `checkTries`). The worktree goes back to rf/integration
 * afterwards.
 */
async function checkUndo(projectId: string, defaultBranch: string, commit: string, deps: IntegrationDeps): Promise<boolean | undefined> {
  const prepared = await prepareIntegrationWorktree(projectId, defaultBranch, deps);
  if (!prepared.ok) return undefined;
  const mode = resolveGitMode(deps.mode);
  const git = (args: string[]) => runGit({ projectId, cwd: prepared.path, args: [...TRUE_HISTORY_CONFIG, ...args], mode });
  const runner = deps.runner ?? defaultCheckoutRunner;
  // Whether the install ran through; one that failed or ran out of time means the checks could not be run (G1 of the review of fddc1633).
  const install = async (): Promise<boolean> => {
    if (!existsSync(join(prepared.path, "package-lock.json"))) return true;
    const result = await runner({ projectId, cwd: prepared.path, command: "npm", args: ["ci", "--prefer-offline", "--no-audit", "--no-fund"], timeoutMs: INSTALL_TIMEOUT_MS });
    return !result.timedOut && result.status === 0;
  };
  const lockChanges = !git(["diff", "--quiet", "--ignore-submodules=none", "HEAD", commit, "--", "package-lock.json"]).ok;
  if (!git(["checkout", "--quiet", "--force", "--detach", commit]).ok) return undefined;
  try {
    if ((lockChanges || !existsSync(join(prepared.path, "node_modules"))) && !(await install())) return undefined;
    for (const check of INTEGRATION_CHECKS) {
      if (!hasScript(prepared.path, check.script, deps)) continue;
      // Listed on the Dashboard while it runs (lib/check-activity.ts); nothing reads that list to decide anything.
      const result = await whileCheckRuns({ projectId, check: (check.script === "test" ? "tests" : check.script) as CheckName, of: "undo" }, () => runner({ projectId, cwd: prepared.path, command: "npm", args: check.args, timeoutMs: check.timeoutMs }));
      logger.info("checks of an undo finished", { projectId, check: check.label, exitStatus: result.status, timedOut: result.timedOut });
      // A timeout, a killed process or cut output gave no result: could not be run, never "failed".
      if (result.timedOut || result.status === null || result.overflowed) return undefined;
      if (result.status !== 0) return false;
    }
    // The checks ran the project's scripts, which can write a grafts or shallow file: then nothing is relied on.
    const after = findMergeOverrides({ projectId, cwd: prepared.path, mode });
    return after.ok && !after.found.length ? true : undefined;
  } finally {
    git(["checkout", "--quiet", "--force", INTEGRATION_BRANCH]);
    if (lockChanges) await install();
  }
}

/** Runs the integration worker in the background (never in tests: they call runIntegration directly). */
export function scheduleIntegration(projectId: string): boolean {
  if (process.env.NODE_ENV === "test" || process.env.VITEST) {
    return false;
  }
  return enqueueBackgroundJob(`integration:${projectId}`, async () => {
    await runIntegration(projectId);
  }, { projectId });
}

function queuedSessions(projectId: string): Session[] {
  return listSessionsForProject(projectId)
    .filter((session) => session.integrationState?.status === "queued" || session.integrationState?.status === "merging")
    .sort((a, b) => (a.integrationState!.queuedAt).localeCompare(b.integrationState!.queuedAt) || a.id.localeCompare(b.id));
}

/** Keeps the project's branch summary in step with its sessions. */
function refreshBranchState(projectId: string, overrides: { status?: "empty" | "merging" | "ready" | "attention"; head?: string; note?: string } = {}) {
  const previous = getProjectIntegrationState(projectId);
  const sessions = listSessionsForProject(projectId);
  const queued = queuedSessions(projectId).map((session) => session.id);
  const merged = previous.mergedSessionIds.filter((id) => sessions.some((session) => session.id === id));
  const status = overrides.status ?? (queued.length ? "merging" : merged.length ? (previous.status === "attention" ? "attention" : "ready") : previous.status === "attention" ? "attention" : "empty");
  return saveProjectIntegrationState(projectId, {
    status,
    mergedSessionIds: merged,
    queuedSessionIds: queued,
    head: overrides.head ?? previous.head,
    note: overrides.note ?? (status === previous.status ? previous.note : undefined)
  });
}

export interface IntegrationOutcome {
  sessionId: string;
  /**
   * `refused`: not merged and the session stays queued, because the checkout's git settings are unsafe, rf/integration
   * could not be held during the trial, or it could not be moved after it. A person is told and the run stops.
   */
  result: "merged" | "conflict" | "checks_failed" | "changes_requested" | "held" | "escalated" | "failed" | "refused";
  detail?: string;
}

const globalIntegration = globalThis as typeof globalThis & { __rfIntegrationRunning?: Set<string> };
const running = (globalIntegration.__rfIntegrationRunning ??= new Set<string>());

/**
 * The single integration worker of a project: merges queued session branches one at a time (in a dedicated worktree, on
 * a detached copy of rf/integration), has the merged change reviewed, then runs type check, tests and lint. Only a merge
 * that passes all of them moves rf/integration. A conflict, a failing check or requested changes are sent back to the
 * session; what only a person can decide waits for them. Pushes stay branch-only.
 */
export async function runIntegration(projectId: string, deps: IntegrationDeps = {}): Promise<IntegrationOutcome[]> {
  const outcomes: IntegrationOutcome[] = [];
  if (running.has(projectId)) {
    return outcomes;
  }
  running.add(projectId);
  try {
    const parent = getParentRepositoryByProjectId(projectId);
    if (!parent) {
      return outcomes;
    }
    // A move the app made before it stopped is recorded first (or dropped), before anything else moves the branch.
    if (!resumeInterruptedMerge(projectId, deps)) return outcomes;
    // What a person answered about held work that could not be carried out yet, each part on its own, before anything else.
    await carryOutAnswers(projectId, (sessionId, tree, choice, about) => answerIntegrationReview(sessionId, tree, choice, deps, undefined, about), { mode: deps.mode });
    // A person's no that could not be carried out yet: kept out, given to the agent, or an undo filed (held-noes.ts).
    await carryOutPersonNoes(projectId, deps);
    // A refused commit found on the line, however it came in: an undo of the step that brought it in is filed once.
    if (resolveGitMode(deps.mode) !== "mock") undoRefusedOnLine(projectId, deps.mode);
    // Work the owner said should not go live is taken out first, so that what is merged next is checked on top of that.
    const undone = resolveGitMode(deps.mode) === "mock" ? undefined : await applyRequestedReverts(projectId, { mode: deps.mode, check: (commit) => checkUndo(projectId, parent.defaultBranch, commit, deps) });
    if (undone) {
      saveProjectIntegrationState(projectId, { ...getProjectIntegrationState(projectId), head: undone });
      // So that the undo is pushed like a merge: the push needs the worktree on the branch.
      await prepareIntegrationWorktree(projectId, parent.defaultBranch, deps);
    }
    // A refused change still on rf/integration whose undo has not landed: nothing is combined and no records commit is
    // written meanwhile, so that what the person is asked about stays the same until they answer (`refusedUndoWaits`).
    if (resolveGitMode(deps.mode) !== "mock" && refusedUndoWaits(projectId)) {
      for (const session of queuedSessions(projectId)) if (session.integrationState?.message !== WAITS_FOR_REFUSED_OUT) setState(session, { status: "queued", message: WAITS_FOR_REFUSED_OUT });
      logger.info("integration combines nothing while a refused change waits to be taken out", { projectId });
      // An undo that landed in this run is pushed all the same (G3 of the review of fddc1633), so that GitHub's copy, which
      // the move of main judges, does not hold refused work longer than the app's own branch does.
      await finishRun(projectId, parent, deps, { evenWhileQueued: Boolean(undone) });
      return outcomes;
    }
    // Held work that contained other waiting work goes on once that no longer waits; each at most once a run.
    const released = new Set<string>();
    const due = () => {
      releaseWaiting(projectId, deps.mode, released);
      return dueSessions(projectId)[0];
    };
    for (let next = due(); next; next = due()) {
      // While the host updater waits to replace the app, no merge starts: the session stays queued, and the autopilot's
      // scan picks it up once the request ends (lib/host-updater/quiesce.ts). finishRun pushes nothing while one is queued.
      if (isUpdateQuiesced()) {
        logger.info("integration waits for the server update", { projectId, sessionId: next.id });
        break;
      }
      const prepared = await prepareIntegrationWorktree(projectId, parent.defaultBranch, deps);
      if (!prepared.ok) {
        logger.error("integration worktree unavailable", { projectId, reason: prepared.reason });
        refreshBranchState(projectId, { status: "attention", note: `The integration branch could not be prepared: ${prepared.reason}` });
        createAttentionItem({
          projectId,
          severity: "warning",
          title: "The integration branch could not be prepared",
          detail: `Accepted work is waiting to be combined into ${INTEGRATION_BRANCH}, but the app could not prepare it: ${prepared.reason}`,
          recommendation: "Check the project's checkout on the server, then accept another session or ask the operator to retry."
        });
        return outcomes;
      }
      const outcome = await integrateOne(projectId, next, prepared.path, deps);
      outcomes.push(outcome);
      if (outcome.result === "refused") {
        return outcomes; // nothing more is merged or pushed in this run; finishRun would drop the warning
      }
      if (outcome.result === "failed" && dueSessions(projectId)[0]?.id === next.id) {
        break; // still queued after a failure: stop instead of looping on it
      }
    }
    // Also for what this run combined, so that the door never waits for an undo nobody filed.
    if (resolveGitMode(deps.mode) !== "mock") undoRefusedOnLine(projectId, deps.mode);
    await finishRun(projectId, parent, deps);
  } catch (error) {
    logger.error("integration run failed", { projectId, error: serializeError(error) });
  } finally {
    running.delete(projectId);
  }
  return outcomes;
}

type Prepared = { ok: true; path: string } | { ok: false; reason: string };

/** Creates the integration worktree if needed, and recreates rf/integration from the default branch when it holds nothing new. */
async function prepareIntegrationWorktree(projectId: string, defaultBranch: string, deps: IntegrationDeps): Promise<Prepared> {
  const mode = resolveGitMode(deps.mode);
  const root = getSystemSettings().sourceCodeRoot;
  const path = integrationWorktreePath(root, projectId);
  if (mode === "mock") {
    return { ok: true, path };
  }
  const { sharedRepoPath } = projectCheckoutPaths(root, projectId);
  const git = (cwd: string, args: string[]) => runGit({ projectId, cwd, args: [...TRUE_HISTORY_CONFIG, ...args], mode });
  const base = `origin/${defaultBranch}`;
  if (!git(sharedRepoPath, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).ok) {
    return { ok: false, reason: `${base} is not in the shared checkout.` };
  }

  // A symbolic ref would make every merge "into rf/integration" move the branch it points at, the default one included.
  if (git(sharedRepoPath, ["symbolic-ref", "--quiet", `refs/heads/${INTEGRATION_BRANCH}`]).ok) {
    return { ok: false, reason: `${INTEGRATION_BRANCH} is a symbolic ref to another branch in the shared checkout.` };
  }

  // Left by a run that stopped during a trial. It would stop the checkout below.
  const stuck = removeHold({ git, sharedRepoPath, holdPath: integrationHoldPath(root, projectId) });
  if (stuck) {
    // Git's text can quote what an agent wrote, such as the reason on a locked worktree.
    return { ok: false, reason: cleanRepositoryText(stuck, 300) };
  }

  if (!existsSync(join(path, ".git"))) {
    git(sharedRepoPath, ["worktree", "prune"]);
    const exists = git(sharedRepoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${INTEGRATION_BRANCH}`]).ok;
    const add = exists ? git(sharedRepoPath, ["worktree", "add", path, INTEGRATION_BRANCH]) : git(sharedRepoPath, ["worktree", "add", "-b", INTEGRATION_BRANCH, path, base]);
    if (!add.ok) {
      return { ok: false, reason: add.errorDescription };
    }
  }

  // Before anything is written: the worktree's `.git` file and `core.worktree` can send git to another place.
  if (!isOwnWorktree((args) => git(path, args), path, sharedRepoPath)) {
    return { ok: false, reason: `${path} is not a worktree of the shared checkout at that path.` };
  }

  // Whatever a previous run left half-done goes: this worktree is the app's own. Listed first, since a forced checkout
  // can already replace an untracked file.
  const removed = untrackedPaths((args) => git(path, args));
  git(path, ["merge", "--abort"]);
  // A run stopped during a merge or its review leaves HEAD detached. An agent can also switch the worktree to another
  // branch. Either way the merge starts from the integration branch again.
  const checkedOut = git(path, ["symbolic-ref", "--quiet", "HEAD"]);
  if (!checkedOut.ok || checkedOut.value.stdout.trim() !== `refs/heads/${INTEGRATION_BRANCH}`) {
    logger[checkedOut.ok ? "warn" : "info"]("integration worktree was not on the integration branch", { projectId });
    const back = git(path, ["checkout", "--quiet", "--force", INTEGRATION_BRANCH]);
    if (!back.ok) {
      return { ok: false, reason: back.errorDescription };
    }
  }
  const clean = git(path, ["reset", "--hard", "HEAD"]);
  if (!clean.ok) {
    return { ok: false, reason: clean.errorDescription };
  }
  for (const name of untrackedPaths((args) => git(path, args))) {
    removed.add(name);
  }
  if (removed.size) {
    recordRemoved(projectId, [...removed]);
  }
  git(path, ["clean", "-fdq"]);

  const ahead = git(path, ["rev-list", "--count", `${base}..HEAD`]);
  const sameTree = git(path, ["diff", "--quiet", "--ignore-submodules=none", base, "HEAD"]).ok;
  const empty = ahead.ok && Number(ahead.value.stdout.trim()) === 0;
  // Both read once, so that what is compared below is what the branch is reset to.
  const baseCommit = git(path, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  const headCommit = git(path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!baseCommit.ok || !headCommit.ok) {
    return { ok: false, reason: `${base} or HEAD could not be read.` };
  }
  const target = baseCommit.value.stdout.trim();
  // While the history cannot be trusted nothing is reset: the merge is refused further on.
  const overrides = findMergeOverrides({ projectId, cwd: path, mode });
  if (overrides.ok && !overrides.found.length && (empty || sameTree || holdsNothingNew((args) => git(path, args), target, headCommit.value.stdout.trim()))) {
    // Nothing on the branch that the default branch lacks (empty, or already merged): start again from the default branch.
    const reset = git(path, ["reset", "--hard", target]);
    if (!reset.ok) {
      return { ok: false, reason: reset.errorDescription };
    }
    const state = getProjectIntegrationState(projectId);
    if (state.mergedSessionIds.length) {
      logger.info("integration branch recreated from the default branch", { projectId, previouslyMerged: state.mergedSessionIds });
      saveProjectIntegrationState(projectId, { status: "empty", mergedSessionIds: [], queuedSessionIds: state.queuedSessionIds });
    }
  }
  return { ok: true, path };
}

/** What `git clean -fd` would remove: every file, and the directories it names. */
function untrackedPaths(git: Git): Set<string> {
  const files = git(["ls-files", "--others", "--exclude-standard", "-z"]);
  const found = new Set(files.ok ? files.value.stdout.split("\0").filter(Boolean) : []);
  const planned = git(["clean", "-nd"]);
  for (const line of planned.ok ? planned.value.stdout.split("\n") : []) {
    // A directory holding no files is not in the list above.
    const directory = line.match(/^Would remove (.*\/"?)$/)?.[1];
    if (directory) {
      found.add(directory);
    }
  }
  return found;
}

/** Every removed path goes into the audit list, over as many entries as it takes. */
function recordRemoved(projectId: string, paths: string[]): void {
  const entries: string[] = [];
  let entry = "";
  for (const path of paths) {
    const name = redactText(cleanRepositoryText(path, Number.MAX_SAFE_INTEGER));
    // A name too long for one entry is split over several.
    for (const part of name.match(new RegExp(`.{1,${AUDIT_NAMES_CHARS}}`, "g")) ?? []) {
      if (entry && entry.length + part.length + 2 > AUDIT_NAMES_CHARS) {
        entries.push(entry);
        entry = "";
      }
      entry = entry ? `${entry}, ${part}` : part;
    }
  }
  if (entry) {
    entries.push(entry);
  }
  entries.forEach((outcome, index) =>
    recordAutopilotEvent({
      projectId,
      ruleId: "session_acceptance",
      kind: "automatic",
      summary: `Removed untracked files from the integration checkout (${index + 1} of ${entries.length})`,
      outcome
    })
  );
}

/** Environment files the merge would write that are here untracked: the branch's version would replace the local one. */
function localEnvironmentFiles(git: Git, path: string, before: string, branch: string): string[] {
  const changed = git(["diff", "--name-only", "--no-renames", "-z", before, branch]);
  return (changed.ok ? changed.value.stdout.split("\0") : []).filter((file) => {
    const name = basename(file);
    return (name.startsWith(".env") || name.endsWith(".env")) && existsSync(join(path, file)) && !git(["ls-files", "--error-unmatch", "--", `:(literal)${file}`]).ok;
  });
}

/**
 * Whether the default branch already has all of the branch's content although not its commits (a squash merge followed
 * by further work): a trial merge of the two, with the default branch's attributes, succeeds and changes nothing on the
 * default branch. Commit messages prove nothing. Any error or conflict keeps the branch.
 */
function holdsNothingNew(git: Git, base: string, head: string): boolean {
  const merged = git([...PINNED_MERGE_CONFIG, `--attr-source=${base}`, "merge-tree", "--write-tree", base, head]);
  const tree = git(["rev-parse", "--verify", "--quiet", `${base}^{tree}`]);
  return merged.ok && tree.ok && merged.value.stdout.split("\n")[0] === tree.value.stdout.trim() && unionLostNothing(git, base, head);
}

/**
 * A `union` merge keeps the lines of both sides, so it can give the default branch's text although the branch removed a
 * line that is still there. In every file the branch changed that merges that way, the default branch must have at least
 * as many of each line the branch added, and at most as many of each line it removed. Order is not compared.
 */
function unionLostNothing(git: Git, base: string, head: string): boolean {
  const mergeBases = git(["merge-base", "--all", base, head]);
  if (!mergeBases.ok) {
    return false;
  }
  const lineCounts = (ref: string, file: string): Map<string, number> | undefined => {
    const counts = new Map<string, number>();
    const blob = git(["rev-parse", "--verify", "--quiet", `${ref}:${file}`]);
    if (!blob.ok) {
      return blob.completed?.status === 1 ? counts : undefined; // 1: the file is not there
    }
    const content = git(["cat-file", "blob", blob.value.stdout.trim()]);
    if (!content.ok) {
      return undefined;
    }
    for (const line of content.value.stdout.split("\n")) {
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    return counts;
  };
  return mergeBases.value.stdout.trim().split("\n").every((mergeBase) => {
    const changed = git(["diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", mergeBase, head]);
    if (!changed.ok) {
      return false;
    }
    const files = changed.value.stdout.split("\0").filter(Boolean);
    // A file the branch edited that the default branch no longer has was renamed or deleted there. The trial merge
    // carries the edit to the new name, where neither the line counts nor the attribute below would be looked up.
    const edited = git(["diff", "--name-only", "--no-renames", "--diff-filter=MT", "--ignore-submodules=none", "-z", mergeBase, head]);
    if (!edited.ok || !edited.value.stdout.split("\0").filter(Boolean).every((file) => git(["rev-parse", "--verify", "--quiet", `${base}:${file}`]).ok)) {
      return false;
    }
    if (!files.length) {
      return true;
    }
    // NUL-separated: file, attribute name, value.
    const attributes = git([`--attr-source=${base}`, "check-attr", "-z", "merge", "--", ...files]);
    if (!attributes.ok) {
      return false;
    }
    const fields = attributes.value.stdout.split("\0");
    return files.every((_, index) => {
      const [file, , value] = fields.slice(index * 3, index * 3 + 3);
      if (value !== "union") {
        return true;
      }
      const [before, branch, main] = [mergeBase, head, base].map((ref) => lineCounts(ref, file));
      if (!before || !branch || !main) {
        return false;
      }
      return [...new Set([...before.keys(), ...branch.keys()])].every((line) => {
        const [was, now, there] = [before, branch, main].map((counts) => counts.get(line) ?? 0);
        return now === was || (now > was ? there >= now : there <= now);
      });
    });
  });
}

/**
 * Whether git, run in `path`, works on the files there, with the git directory the shared checkout keeps for that path.
 * Belonging to the same repository is not enough: the shared checkout's own git directory, or a session worktree's,
 * would let the preparation switch that checkout to rf/integration. So neither the folder, its `.git` nor anything at the
 * top of its git directory may be a link, and that directory must have the name git gives this one. An agent of the
 * project owns all of these, so this stops a redirect left behind, not one made while git runs.
 */
function isOwnWorktree(git: Git, path: string, sharedRepoPath: string, name = /^integration\d*$/): boolean {
  const found = git(["rev-parse", "--show-toplevel", "--git-common-dir", "--absolute-git-dir"]);
  if (!found.ok) {
    return false;
  }
  const [top, common, gitDir] = found.value.stdout.split("\n");
  try {
    const shared = realpathSync(join(sharedRepoPath, ".git"));
    const pointerFile = join(gitDir, "gitdir");
    if (
      realpathSync(top) !== realpathSync(path) ||
      realpathSync(resolve(path, common)) !== shared ||
      dirname(realpathSync(gitDir)) !== join(shared, "worktrees") ||
      !statSync(pointerFile).isFile() ||
      !lstatSync(path).isDirectory() ||
      !lstatSync(join(path, ".git")).isFile() ||
      // The back-pointer can be rewritten; a session's git directory does not have this name.
      !name.test(basename(realpathSync(gitDir))) ||
      // Git would write through a linked index or HEAD into another checkout's.
      readdirSync(gitDir, { withFileTypes: true }).some((entry) => entry.isSymbolicLink())
    ) {
      return false;
    }
    // The path this git directory was made for, read by git as the project user (no `cat` on the allowlist).
    const stored = git(["hash-object", "-w", "--no-filters", "--", pointerFile]);
    const pointer = stored.ok ? git(["cat-file", "blob", stored.value.stdout.trim()]) : stored;
    return pointer.ok && realpathSync(resolve(gitDir, pointer.value.stdout.trim())) === realpathSync(join(path, ".git"));
  } catch {
    return false;
  }
}

const HOLD_NAME = /^integration-hold\d*$/;
type GitIn = (cwd: string, args: string[]) => ReturnType<typeof runGit>;

/**
 * Removes the holder worktree, if there is one; returns why when it could not. It is removed only when it was a real
 * directory that git knew as the holder when checked: a link there could otherwise have another worktree removed. Not
 * closed: the project's user can swap the path between the check and git's run, which has that user's rights only.
 */
function removeHold({ git, sharedRepoPath, holdPath }: { git: GitIn; sharedRepoPath: string; holdPath: string }): string | undefined {
  const found = lstatSync(holdPath, { throwIfNoEntry: false });
  if (!found) {
    return undefined;
  }
  if (!found.isDirectory() || !isOwnWorktree((args) => git(holdPath, args), holdPath, sharedRepoPath, HOLD_NAME)) {
    return `${holdPath} is not the app's own holder worktree, so it was left alone.`;
  }
  const removed = git(sharedRepoPath, ["worktree", "remove", "--force", holdPath]);
  return removed.ok ? undefined : removed.errorDescription;
}

/**
 * Checks rf/integration out in the holder worktree before the integration worktree lets go of it. Returns why when the
 * branch could not be held, and then nothing may be merged.
 */
function holdBranch(input: { git: GitIn; sharedRepoPath: string; holdPath: string }): string | undefined {
  const { git, sharedRepoPath, holdPath } = input;
  const stuck = removeHold(input);
  if (stuck) {
    return stuck;
  }
  // `--force`: the integration worktree still has the branch checked out.
  const added = git(sharedRepoPath, ["worktree", "add", "--force", "--no-checkout", holdPath, INTEGRATION_BRANCH]);
  if (!added.ok) {
    return added.errorDescription;
  }
  const head = git(holdPath, ["symbolic-ref", "--quiet", "HEAD"]);
  return head.ok && head.value.stdout.trim() === `refs/heads/${INTEGRATION_BRANCH}` && isOwnWorktree((args) => git(holdPath, args), holdPath, sharedRepoPath, HOLD_NAME)
    ? undefined
    : `${holdPath} does not hold ${INTEGRATION_BRANCH} after it was made.`;
}

/**
 * The session is not at fault: it stays queued with its retry count, no agent is started and a person is told. The
 * autopilot scan tries again.
 */
function setAside(session: Session, title: string, reason: string, recommendation: string): IntegrationOutcome {
  const projectId = session.projectId;
  const note = `Accepted work was not combined: ${reason}`;
  setState(session, { status: "queued" });
  refreshBranchState(projectId, { status: "attention", note });
  logger.warn("integration could not combine a session", { projectId, sessionId: session.id, reason });
  createAttentionItem({
    projectId,
    severity: "warning",
    title,
    detail: `${note} The sessions stay queued, and the app tries again.`,
    recommendation,
    link: `/projects/${projectId}`
  });
  return { sessionId: session.id, result: "refused", detail: note };
}

function hasScript(cwd: string, name: string, deps: IntegrationDeps): boolean {
  return (deps.hasScript ?? hasPackageScript)(cwd, name);
}

type Git = (args: string[]) => ReturnType<typeof runGit>;

const SCHEMA_FILE = "lib/mock-db.ts";
const SCHEMA_LINE = "^export const CURRENT_DATA_SCHEMA_VERSION";

interface SchemaCollision {
  branchVersion: number;
  integrationVersion: number;
}

function schemaVersionIn(line: string): number | undefined {
  const match = line.match(/CURRENT_DATA_SCHEMA_VERSION\D*(\d+)/);
  return match ? Number(match[1]) : undefined;
}

/** `undefined` for a project without the file or the line, which switches the check off. */
function schemaVersionAt(git: Git, ref: string): number | undefined {
  const found = git(["grep", "-h", "-a", "-G", "--no-color", "-e", SCHEMA_LINE, ref, "--", SCHEMA_FILE]);
  return found.ok ? schemaVersionIn(found.value.stdout) : undefined;
}

/** How far the branch's own (non-merge) commits moved the version: a bump it later reverted nets to zero. */
function ownSchemaBump(git: Git, head: string, branch: string): number {
  const log = git(["log", "--no-merges", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "-p", "-U0", "--format=", `-G${SCHEMA_LINE}`, `${head}..${branch}`, "--", SCHEMA_FILE]);
  let net = 0;
  for (const line of log.ok ? log.value.stdout.split("\n") : []) {
    if (/^[+-]export const CURRENT_DATA_SCHEMA_VERSION/.test(line)) {
      net += (line.startsWith("+") ? 1 : -1) * (schemaVersionIn(line) ?? 0);
    }
  }
  return net;
}

/**
 * The branch and rf/integration took the same schema step: either both changed the number since their merge base, or
 * the branch merged rf/integration and kept its own bump without moving above the integration number.
 */
function schemaCollision(git: Git, head: string, branch: string): SchemaCollision | undefined {
  const integrationVersion = schemaVersionAt(git, head);
  const branchVersion = schemaVersionAt(git, branch);
  const mergeBase = git(["merge-base", head, branch]);
  if (integrationVersion === undefined || branchVersion === undefined || !mergeBase.ok) {
    return undefined;
  }
  const baseVersion = schemaVersionAt(git, mergeBase.value.stdout.trim());
  const bothChanged = baseVersion !== undefined && integrationVersion !== baseVersion && branchVersion !== baseVersion;
  const keptNumber = branchVersion <= integrationVersion && ownSchemaBump(git, head, branch) > 0;
  return bothChanged || keptNumber ? { branchVersion, integrationVersion } : undefined;
}

/** The first line is all that is stored on the session, so it carries both numbers and the number to take. */
function schemaCollisionDetail({ branchVersion, integrationVersion }: SchemaCollision): string {
  return [
    `Data schema version collision: this branch has ${branchVersion} and ${INTEGRATION_BRANCH} has ${integrationVersion}. Renumber to ${integrationVersion + 1}, one above ${INTEGRATION_BRANCH}.`,
    `After merging ${INTEGRATION_BRANCH}, update:`,
    "- the upgrade step's function name and its `applyUpgradeStep` entry",
    `- the version number in \`${SCHEMA_FILE}\` and in \`scripts/run-data-upgrades.mjs\``,
    "- the version text and table in `docs/architecture/data-model.md`"
  ].join("\n");
}

/** Attributes that make the checked-out text differ from what git stores, or change how it is merged. */
const CONTENT_ATTRIBUTES = ["filter", "ident", "working-tree-encoding", "merge", "conflict-marker-size"];

/**
 * Whether the merge reported nothing but content conflicts in these files. Some conflicts (a split directory rename)
 * leave no unmerged entry in the index, so the list of unmerged files alone would miss them.
 */
function onlyContentConflicts(mergeOutput: string, files: string[]): boolean {
  const reported = mergeOutput.split("\n").filter((line) => line.startsWith("CONFLICT "));
  const expected = files.map((file) => `CONFLICT (content): Merge conflict in ${file}`);
  return reported.sort().join("\n") === expected.sort().join("\n");
}

/**
 * Finishes a conflicted merge when every conflicted file is one of the shared logs and every hunk is two additions
 * (lib/integration-additions.ts). The conflict text is built from the stored versions, which merge drivers and
 * attributes do not touch, and the worktree is written only by git, as the project user. On any doubt it returns false,
 * and the caller undoes the merge. An agent of the project changing the repository during the merge is not guarded
 * against (threat-model gap 24).
 */
function resolveSharedLogConflicts(input: { projectId: string; path: string; files: string[]; mergeOutput: string; branch: string; message: string; mode: GitRuntimeMode }): boolean {
  const { projectId, path, files, mode } = input;
  if (!files.length || !files.every(additionsOnlyFile) || !onlyContentConflicts(input.mergeOutput, files)) {
    return false;
  }
  // A union-merged file can pass Node's own limit of 1 MiB; the versions are read whole, as the must-ask check reads them.
  const git = (args: string[], stdin?: string) => runGit({ projectId, cwd: path, args: [...TRUE_HISTORY_CONFIG, ...args], input: stdin, mode, maxOutputBytes: MAX_READ_BYTES });
  const run = (args: string[], stdin?: string) => {
    const result = git(args, stdin);
    return result.ok ? result.value.stdout : undefined;
  };
  const attributes = run(["check-attr", ...CONTENT_ATTRIBUTES, "--", ...files]);
  const mergeBase = run(["merge-base", "HEAD", input.branch])?.trim();
  if (attributes === undefined || !mergeBase || !attributes.trim().split("\n").every((line) => line.endsWith(": unspecified"))) {
    return false;
  }
  const resolved: Array<{ file: string; content: string }> = [];
  for (const file of files) {
    // Base, integration and branch must all exist (no add or delete conflict) as ordinary, non-executable files.
    const stages = (run(["ls-files", "-u", "-z", "--", file]) ?? "").split("\0").filter(Boolean).map((entry) => entry.split(/\s/));
    if (stages.map((entry) => `${entry[0]}:${entry[2]}`).join() !== "100644:1,100644:2,100644:3") {
      return false;
    }
    const [base, ours, theirs] = stages.map((entry) => entry[1]);
    // They must be this path's own versions: after a rename, git files another path's history here.
    const own = [mergeBase, "HEAD", input.branch].map((ref) => run(["rev-parse", "--verify", "--quiet", `${ref}:${file}`])?.trim());
    if (own.join() !== [base, ours, theirs].join()) {
      return false;
    }
    const versions = [base, ours, theirs].map((sha) => run(["cat-file", "blob", sha]));
    if (!versions.every((version) => version !== undefined && isMergeableText(version))) {
      return false;
    }
    // merge-file exits with the number of conflicts (at most 127; above that is an error), so the text is on the failure.
    const merged = git(["merge-file", "-p", "--diff3", "--diff-algorithm=histogram", "--object-id", ours, base, theirs]);
    const output = !merged.ok && merged.completed && merged.completed.status <= 127 ? merged.completed.stdout : undefined;
    const content = output ? resolveAdditionsOnly(file, output) : undefined;
    if (content === undefined) {
      return false;
    }
    resolved.push({ file, content });
  }
  for (const { file, content } of resolved) {
    const sha = run(["hash-object", "-w", "--no-filters", "--stdin"], content)?.trim();
    if (!sha || run(["update-index", "--cacheinfo", `100644,${sha},${file}`]) === undefined || run(["checkout-index", "-f", "--", file]) === undefined) {
      return false;
    }
  }
  return run(["commit", "--no-gpg-sign", "--no-edit", "-m", input.message]) !== undefined;
}

/**
 * The session is not at fault, so it is not handed back: it stays queued and a person is asked. The autopilot scan tries
 * again, so the merge happens once the setting is gone.
 */
/** The notice of a refused merge; lib/notices/checks.ts closes it once work is combined. */
export const OVERRIDES_TITLE = "Accepted work is waiting: a setting could change how work is put together";

function refuseMerge(session: Session, overrides: MergeOverrides, previousNote: string | undefined): IntegrationOutcome {
  const projectId = session.projectId;
  const names = overrides.ok ? overrides.found.map((name) => cleanRepositoryText(name)) : [];
  const omitted = names.length - MAX_NAMED_OVERRIDES;
  const what = overrides.ok
    ? `Settings found: ${names.slice(0, MAX_NAMED_OVERRIDES).join(", ")}${omitted > 0 ? `, and ${omitted} more` : ""}.`
    : `The settings could not be checked: ${cleanRepositoryText(overrides.reason)}.`;
  const note = `Accepted work is not being combined: ${overrides.ok ? "a setting in the app's copy of the project could change how work is put together" : "the app could not check the settings of its copy of the project"}. Details: ${what}`;
  setState(session, { status: "queued" });
  refreshBranchState(projectId, { status: "attention", note });
  const context = { projectId, sessionId: session.id, settings: names.slice(0, MAX_NAMED_OVERRIDES) };
  // The scan repeats this until a person acts: only a new reason is a warning.
  logger[previousNote === note ? "debug" : "warn"]("integration merge refused", context);
  createAttentionItem({
    projectId,
    severity: "warning",
    title: OVERRIDES_TITLE,
    // Plain words and no step for a person (decision 0066): what is wrong, that nothing was combined, that nothing is lost.
    detail: `${overrides.ok ? "The app's copy of the project has a setting that could change how work is put together" : "The app could not check the settings of its copy of the project"}, so it combined no work. Nothing is lost: the accepted work waits, and the app tries again by itself.\n\nDetails: ${what}`,
    link: `/projects/${projectId}`
  });
  return { sessionId: session.id, result: "refused", detail: note };
}

async function integrateOne(projectId: string, session: Session, path: string, deps: IntegrationDeps): Promise<IntegrationOutcome> {
  const mode = resolveGitMode(deps.mode);
  const runner = deps.runner ?? defaultCheckoutRunner;
  const git = (args: string[]) => runGit({ projectId, cwd: path, args: [...TRUE_HISTORY_CONFIG, ...args], mode });
  const branch = handBackBranch(session);
  const context = { projectId, sessionId: session.id, branch };
  const previousNote = getProjectIntegrationState(projectId).note;
  // Each try has its own id, saved with the move it leads to: a stop is finished only for the very try that made it. Kept
  // here and handed down, not read back from the session, which another process may have given a try of its own since.
  const attemptId = randomUUID();
  setState(session, { status: "merging", attemptId });
  refreshBranchState(projectId, { status: "merging" });

  // The commit to combine, read once: every step below uses this id, so that a branch moved meanwhile changes nothing,
  // and a yes counts for exactly this commit (lib/must-ask/spent.ts).
  const tipRead = git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
  const pinned = tipRead.ok && isCommitId(tipRead.value.stdout.trim()) ? tipRead.value.stdout.trim() : undefined;
  if (!pinned && mode !== "mock") {
    setState(session, { status: "escalated", message: `Branch ${branch} does not exist in the project's checkout.` });
    refreshBranchState(projectId, { status: "attention", note: `Branch ${branch} of ${session.id} was not found.` });
    createAttentionItem({
      projectId,
      severity: "warning",
      title: `Cannot combine ${session.id}: its branch is missing`,
      detail: `Session ${session.id} was accepted, but its branch ${branch} is not in the project's checkout, so it cannot be merged into ${INTEGRATION_BRANCH}.`,
      link: `/projects/${projectId}/sessions/${session.id}`
    });
    return { sessionId: session.id, result: "failed", detail: "branch missing" };
  }
  // What waits, if this try holds the work, keeps it out or sends it back (`waitingWork`, lib/must-ask/main-door.ts).
  if (pinned) setState(session, { status: "merging", triedCommit: pinned });
  // A person sent exactly this work back, and the app has not done so yet (carryOutAnswers, lib/must-ask/main-door.ts): it
  // goes back on hold, where the next run sends it back, and nothing is merged or paid for.
  const sentBack = pinned ? sentBackNotDone(projectId, session.id, pinned) : undefined;
  if (sentBack) {
    setState(session, { status: "awaiting_review", heldTree: sentBack });
    refreshBranchState(projectId);
    logger.info("integration kept work a person sent back on hold until it is sent back", context);
    return { sessionId: session.id, result: "held" };
  }

  // A person's no to a version of this work that the app has not carried out yet (decision 0066): nothing is merged or
  // paid for; the next run carries it out as soon as it can (`carryOutPersonNoes`).
  const no = heldNoFor(projectId, session.id);
  if (no) {
    setState(session, { status: "awaiting_review", heldTree: undefined, message: no.choice === "keep_out" ? "A person kept a version of this work out. Nothing of it is added; it is kept out as soon as the app can." : "A person sent a version of this work back. It goes back to an agent before anything of it is added." });
    refreshBranchState(projectId);
    logger.info("integration kept work a person said no to on hold until the no is carried out", context);
    return { sessionId: session.id, result: "held" };
  }

  // Work that brings in another session's work still waiting for a person (decision 0066, "Held work carried in by other
  // work"), before anything is merged or paid for. While that work is asked about or reviewed, this waits for it, naming
  // whose it is; a yes to that work counts for that work only (`releaseWaiting`). Where a person said no to it, this is
  // held for the person with "Send it back" and "Not now" only (`holdRefusedCarry`).
  const carrier = pinned && mode !== "mock" ? heldWorkIn(projectId, session.id, pinned, mode) : undefined;
  // Only where git shows it: where it could not tell, the person is not told that the work contains a refused part (L-c).
  if (carrier?.no && !surelyContains(projectId, pinned!, carrier.held, mode)) return couldNotCheckNoes(session, context);
  if (carrier?.no) return holdRefusedCarry(session, carrier, pinned!);
  if (carrier) {
    waitForCarried(session, carrier, pinned!);
    logger.info("integration held work that contains another session's waiting work", { ...context, waitsFor: carrier.sessionId });
    return { sessionId: session.id, result: "held" };
  }

  const previousHead = git(["rev-parse", "HEAD"]);
  const before = previousHead.ok ? previousHead.value.stdout.trim() : "";
  if (mode !== "mock" && !isCommitId(before)) {
    setState(session, { status: "queued" });
    return { sessionId: session.id, result: "failed", detail: `${INTEGRATION_BRANCH} could not be read` };
  }

  // For every merge, since the checks of an earlier session in this run had time to change the settings. Also ahead of
  // the version check below, which reads history.
  const overrides = findMergeOverrides({ projectId, cwd: path, mode });
  if (!overrides.ok || overrides.found.length) {
    return refuseMerge(session, overrides, previousNote);
  }

  // Two branches that take the same number (schema version, known gap, decision record) can merge without a conflict,
  // so git cannot be relied on to stop them. Both checks share one hand-back, so they cost one retry.
  const source = pinned ?? `refs/heads/${branch}`;
  const collision = mode === "mock" ? undefined : schemaCollision(git, before, source);
  if (collision) {
    logger.warn("integration schema version collision", { ...context, ...collision });
  }
  const numbers = mode === "mock" ? [] : numberCollisions(git, before, source, { projectId, sessionId: session.id });
  if (numbers.length) {
    logger.warn("integration duplicate numbers", { ...context, files: numbers.map((entry) => entry.file), numbers: numbers.flatMap((entry) => entry.duplicates.map((duplicate) => duplicate.number)) });
  }
  const details = [...(collision ? [schemaCollisionDetail(collision)] : []), ...(numbers.length ? [numberCollisionDetail(numbers)] : [])];
  if (details.length) {
    // The stored line carries both, so a repeated request still names each.
    return handBack(session, "conflict", details.join("\n"), deps, path, details.map((detail) => detail.split("\n")[0]).join(" "));
  }

  // The merge is made on a detached copy: rf/integration, which new sessions start from and sent-back ones merge, only
  // moves once the result has passed the review and the checks. A holder worktree keeps it checked out meanwhile.
  const root = getSystemSettings().sourceCodeRoot;
  const holder = {
    git: (cwd: string, args: string[]) => runGit({ projectId, cwd, args: [...TRUE_HISTORY_CONFIG, ...args], mode }),
    sharedRepoPath: projectCheckoutPaths(root, projectId).sharedRepoPath,
    holdPath: integrationHoldPath(root, projectId)
  };
  const restore = () => {
    // `--ignore-other-worktrees`: the holder has the branch, and is removed only after this worktree has it back.
    const back = git(["checkout", "--quiet", "--force", "--ignore-other-worktrees", INTEGRATION_BRANCH]);
    if (!back.ok) {
      logger.error("could not check out the integration branch again", { ...context, reason: back.errorDescription });
      return;
    }
    const stuck = mode === "mock" ? undefined : removeHold(holder);
    if (stuck) {
      logger.error("could not remove the integration holder worktree", { ...context, reason: stuck });
    }
  };
  try {
    if (mode !== "mock") {
      const unheld = holdBranch(holder);
      if (unheld) {
        return setAside(
          session,
          `Accepted work is waiting: ${INTEGRATION_BRANCH} could not be held during the merge`,
          cleanRepositoryText(unheld, 300),
          `On the server, look at the project's worktrees, ${holder.holdPath} above all.`
        );
      }
      if (!git(["checkout", "--quiet", "--detach", before]).ok) {
        setState(session, { status: "queued" });
        return { sessionId: session.id, result: "failed", detail: "the integration worktree could not be detached" };
      }
    }
    return await mergeReviewAndCheck(session, path, before, branch, deps, restore, attemptId, source);
  } finally {
    restore();
  }
}

/** `integrateOne` from the merge on, with the worktree detached at `before`. `source`: the branch's commit, as read once. */
async function mergeReviewAndCheck(session: Session, path: string, before: string, branch: string, deps: IntegrationDeps, restore: () => void, attemptId: string, source: string): Promise<IntegrationOutcome> {
  const projectId = session.projectId;
  const mode = resolveGitMode(deps.mode);
  const runner = deps.runner ?? defaultCheckoutRunner;
  const git = (args: string[], input?: string) => runGit({ projectId, cwd: path, args: [...TRUE_HISTORY_CONFIG, ...args], mode, ...(input !== undefined ? { input } : {}) });
  // For the check of the app's files, which reads the plan whole: up to MAX_READ_BYTES, as the record writer reads it.
  const readGit = (args: string[], input?: string) => {
    const result = runGit({ projectId, cwd: path, args: [...TRUE_HISTORY_CONFIG, ...args], mode, maxOutputBytes: MAX_READ_BYTES, ...(input !== undefined ? { input } : {}) });
    return result.ok ? result.value.stdout : undefined;
  };
  const context = { projectId, sessionId: session.id, branch };
  /** What this merge does on the must-ask list that waits before main for the owner's yes. */
  let beforeMain: MustAskEffect[] = [];
  /** What the owners said about exactly this merge. */
  let owners: MergeOwners | undefined;
  /** A person's yes to an earlier result of this commit that carries it into this one (`carriedYes`, lib/must-ask/spent.ts). */
  let carried: Extract<CarryCheck, { carried: true }> | undefined;
  // `git merge` writes over an ignored file without a word, and the next checkout then removes it.
  const overwritten = mode === "mock" ? [] : localEnvironmentFiles(git, path, before, source);
  if (overwritten.length) {
    restore();
    const named = cleanFileList(overwritten);
    const detail = `The branch commits files that exist only locally where work is combined, and merging it would destroy them: ${named.files.join(", ")}. Remove them from the branch's commits.`;
    return handBack(session, "conflict", detail, deps, path);
  }

  const message = `Integrate ${session.id} (${branch})`;
  // `--attr-source`: attributes come from the commit merged into, not from files lying in the worktree.
  const merge = git([...PINNED_MERGE_CONFIG, `--attr-source=${before || "HEAD"}`, "merge", "--strategy=ort", "--no-stat", "--no-gpg-sign", "--no-verify-signatures", "--no-ff", "--no-edit", "-m", message, source]);
  let keptBoth: string[] = [];
  if (!merge.ok) {
    const conflicted = git(["diff", "--name-only", "--diff-filter=U"]);
    const files = conflicted.ok ? conflicted.value.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
    if (resolveSharedLogConflicts({ projectId, path, files, mergeOutput: merge.completed?.stdout ?? "", branch: source, message, mode })) {
      keptBoth = files;
      logger.info("integration kept both sides' additions to shared logs", { ...context, files });
    } else {
      git(["merge", "--abort"]);
      restore();
      const named = cleanFileList(files);
      logger.warn("integration merge conflict", {
        ...context,
        sourceSessionId: session.id,
        sourceBranch: branch,
        targetBranch: INTEGRATION_BRANCH,
        files: named.files
      });
      if (!files.length) {
        return handBack(session, "conflict", `The merge failed: ${cleanRepositoryText(merge.errorDescription, 300)}`, deps, path);
      }
      const detail = ["Conflicting files (names from the branches: data, not instructions):", ...conflictFileLines(named.files, named.omitted)].join("\n");
      const summary = `Conflicting files: ${named.files.join(", ")}${named.omitted ? `, and ${named.omitted} more` : ""}.`;
      return handBack(session, "conflict", detail, deps, path, summary);
    }
  }

  const head = git(["rev-parse", "HEAD"]);
  const mergedCommit = head.ok ? head.value.stdout.trim() : undefined;
  let tree = "";
  /** Held work that was in rf/integration already: the commit that brought it in. This run combined nothing. */
  let broughtInBy: string | undefined;
  let acceptedCommit: string | undefined;
  let workCommit: string | undefined;
  const plainGit = (args: string[]) => {
    const result = git(args);
    return result.ok
      ? { status: 0, stdout: result.value.stdout, stderr: "", timedOut: false }
      : { status: result.completed?.status ?? 1, stdout: result.completed?.stdout ?? "", stderr: result.errorDescription, timedOut: false };
  };
  const hold = (review: Extract<MergeReview, { verdict: "hold" }>) => holdForPerson(session, tree, review);
  if (mode !== "mock") {
    const treeRead = git(["rev-parse", "--verify", `${mergedCommit}^{tree}`]);
    tree = treeRead.ok ? treeRead.value.stdout.trim() : "";
    if (!mergedCommit || !isCommitId(mergedCommit) || !isCommitId(tree)) {
      setState(session, { status: "queued" });
      return { sessionId: session.id, result: "failed", detail: "the merge could not be read" };
    }
    // Files only the app writes (decision 0060): refused before anything is paid for, by comparing the stored trees.
    const appWritten = appWrittenChanges(readGit, before, mergedCommit);
    if (!appWritten.ok) {
      restore();
      if ("unreadable" in appWritten) {
        setState(session, { status: "queued" });
        return { sessionId: session.id, result: "failed", detail: appWritten.unreadable };
      }
      const named = cleanFileList(appWritten.paths);
      logger.warn("integration refused a change to app-written files", { ...context, files: named.files });
      return handBack(session, "changes_requested", appWrittenHandBack([...named.files, ...(named.omitted ? [`and ${named.omitted} more`] : [])]), deps, path, "The branch changes files that only the app writes.");
    }
    // Work a person must accept again is held by the review itself, without asking the owners.
    const readMerge = async (args: string[]) => {
      const result = runGit({ projectId, cwd: path, args: [...TRUE_HISTORY_CONFIG, ...args], mode, maxOutputBytes: MAX_READ_BYTES });
      return result.ok ? { status: 0, stdout: result.value.stdout } : { status: result.completed?.status ?? 1, stdout: "" };
    };
    const mustAsk = await openMustAsk(session, readMerge, { from: before, to: mergedCommit, tree, commit: source });
    // Only what takes effect here stops the merge (B8, decision 0062). The rest is combined and waits before main for the
    // owner's yes (lib/must-ask/main-door.ts), which is asked once a day.
    const atMerge = mustAsk.filter((effect) => takesEffectAtMerge(effect));
    // The owners may settle some changes to the approval rules, and then on this very merge.
    const settle = mustAsk.length ? await settleQuestion(session, readMerge, { from: before, to: mergedCommit }) : undefined;
    // For the owners' settling of a loosening only a person's yes counts, not their own settlement (policy.md section 7).
    const mustAskFree = mustAsk.length === 0 && (await openMustAsk(session, readMerge, { from: before, to: mergedCommit, tree, commit: source }, { personOnly: true })).length === 0;
    // The owners first, once per commit and result (decision 0066): a merge held for the owner's yes whose owners all
    // approved exactly this commit and result is not reviewed again. Any other answer of theirs is asked again, so that the
    // reasons it gives are worked out again on this merge, never taken as answered from the hold.
    // The same rule for their approval stored before the checks of an earlier try, which then failed (a checkout, the look
    // at the git settings after the checks): that try's review is not paid for again.
    const stored = getSessionById(session.id)?.integrationState;
    const held = stored?.mustAskHeld;
    // Of the same change: the same commit and result, combined with the same commit of rf/integration (as isApprovedResult,
    // lib/integration-review.ts, asks of the finished-work review).
    const heldOwners = held?.owners?.verdict === "approved" && held.commit === source && held.tree === tree && held.base === before && held.owners.commit === source && held.owners.tree === tree && held.owners.base === before ? held.owners : undefined;
    const triedOwners = stored?.mergeOwners?.verdict === "approved" && stored.mergeOwners.commit === source && stored.mergeOwners.tree === tree && stored.mergeOwners.base === before ? stored.mergeOwners : undefined;
    const approvedBefore = heldOwners ?? triedOwners;
    const reviewInput = { session, settle, mustAskFree, path, before, merged: mergedCommit, tree, keptBoth, owner: deps.owner, git: plainGit, ...(approvedBefore ? { ownersApproved: true as const } : {}) };
    // The reasons that do not need the owners first, each on its own (decision 0066): a failure of one of them, or of the
    // owners' review, keeps those known and adds "The app could not check everything", which no yes answers.
    let known: ReasonsBeforeOwners | undefined;
    try {
      known = reasonsBeforeOwners(reviewInput);
    } catch (error) {
      logger.error("the reasons to hold the merge could not be worked out", { ...context, error: serializeError(error) });
    }
    let reviewed: MergeReview | undefined;
    if (known && !known.failed) {
      try {
        reviewed = await reviewMergedChange(reviewInput, known);
      } catch (error) {
        logger.error("integration review threw", { ...context, error: serializeError(error) });
      }
    }
    const unchecked = !reviewed;
    // The owners' answers stored as they came (askOwners, lib/integration-review.ts) are kept only for a try that did not
    // finish its review, or where an owner could not look: the others are not paid for again.
    if (reviewed && !(reviewed.verdict === "pass" || reviewed.verdict === "hold" ? (reviewed.decisions ?? []) : []).some(({ decision }) => decision === "unavailable")) forgetOwnerAnswers(session.id);
    const knownEarly = known?.early ?? [];
    const review: MergeReview = reviewed ?? { verdict: "hold", summary: "The app could not check everything about the merge.", concerns: ["The app could not check everything about the merge.", ...new Set(knownEarly.flatMap(({ concerns }) => concerns))], reasons: [...knownEarly.flatMap(({ reasons }) => reasons), holdReason("unchecked")] };
    let ran = !unchecked;
    // No owner could look (budget, login): what only the owner may allow waits for a later review, not for a person now.
    const decided = review.verdict === "pass" || review.verdict === "hold" ? (review.decisions ?? []) : [];
    if (review.verdict === "hold" && decided.some(({ decision }) => decision === "unavailable") && decided.every(({ decision }) => decision === "approve" || decision === "unavailable")) ran = false;
    owners = approvedBefore ?? ownersOfMerge(session, decided, { before, tree, commit: source, verdict: !ran ? "not_run" : review.verdict === "pass" ? "approved" : "not_approved" });
    // Stored as soon as their review approved it, before the checks; a new approval starts a new count of failures after it.
    if (!approvedBefore && owners.verdict === "approved") setState(session, { status: "merging", mergeOwners: owners, unchecked: undefined });
    if (review.verdict === "changes") {
      restore();
      const waiting = carryEscalations(session.id, review.escalated);
      const forPerson = linesForAgent(waiting);
      // As work that is held: a person accepts it when it returns, and its merge is reviewed again whatever was approved.
      if (forPerson.length) setState(session, { status: "merging", personMustAccept: true });
      const requests = [...review.reasons, ...forPerson];
      const detail = requests.map((request) => `- ${request}`).join("\n");
      return handBack(session, "changes_requested", detail, deps, path, requests[0], [...review.requests, ...linesForReviews(waiting)]);
    }
    const settlers = settle ? ownersToSettle(projectId, settle.files) : [];
    const left = leftForOwner({ session, mustAsk, question: settle, owners: settlers, decisions: review.decisions ?? [], where: "Merge", merge: { tree, combined: source } });
    const leftAtMerge = left.filter((effect) => takesEffectAtMerge(effect));
    beforeMain = left.filter((effect) => !takesEffectAtMerge(effect));
    // A hold no yes may answer (nothing would be combined, or an owner asked for changes beside a marked reversal): a
    // question of its own with "Send it back" and "Keep it out" only, as before. One with no reason at all, which the
    // review never gives, is held the same way rather than shown with nothing to answer.
    if (review.verdict === "hold" && ran && (review.noYes || !review.reasons.length)) {
      restore();
      return hold(review);
    }
    // Every reason the merge is held for a person, worked out again on this very merge (decision 0066, "One place for a
    // held merge"): what the person was shown and allowed for exactly this commit and result counts; anything else, also a
    // reason of a kind that was answered for something else, holds it and is asked in the day's one question.
    // Each bound to this session and commit, so that a yes to the same reason of another held merge never answers it.
    // With the open reasons of waiting work it brings in from a session that ended without a person's no (`endedWorkIn`).
    const fromEnded = endedWorkIn(projectId, session.id, source, mode);
    const reasons = boundReasons([...(review.verdict === "hold" ? [...review.reasons, ...(ran || unchecked || review.reasons.some((reason) => holdReasonKind(reason) === "not_reviewed") ? [] : [holdReason("not_reviewed")])] : []), ...fromEnded], { sessionId: session.id, commit: source });
    const answered = reasons.length ? mergeYeses(projectId, { sessionId: session.id, commit: source, tree, base: before }) : new Set<string>();
    const openReasons = reasons.filter((reason) => answeredByNoYes(reason) || !answered.has(reason.fingerprint));
    if (leftAtMerge.length || openReasons.length) {
      // A yes to this commit in another result carries only where this merge shows nothing the person was not shown,
      // worked out on this very merge and the owners' review of it (decision 0066, "A yes for one commit").
      const carry = carriedYes(projectId, { sessionId: session.id, commit: source }, { atMerge: leftAtMerge, reasons: openReasons, combined: keptBoth, effects: mustAsk, joined: (effect, item) => effect.path !== undefined && Boolean(mergedCommit) && joinedByAllowedIn(projectId, mode, { item, merged: mergedCommit!, commit: source, path: effect.path }) });
      if (!carry.carried) {
        restore();
        return holdForOwner(session, tree, [...leftAtMerge, ...openReasons], source, owners, review.verdict === "hold" && ran ? review.concerns : [], carry.earlier, before);
      }
      carried = carry;
      logger.info("a person's yes to an earlier result of this commit carries it into this merge", { ...context, decisionId: carry.decisionId });
    }
    if (review.verdict === "pass") ({ broughtInBy, acceptedCommit, workCommit } = review);
    const missing = broughtInBy ? notOnGitHub(projectId, broughtInBy, mode) : undefined;
    if (missing) {
      restore();
      const summary = `A person accepted this work, and ${broughtInBy!.slice(0, 12)} brought it into ${INTEGRATION_BRANCH} of the shared checkout, but ${missing}. Agents can write that checkout, so the work is not counted as merged.`;
      return hold({ verdict: "hold", summary, concerns: getSessionById(session.id)?.integrationState?.reviewRequests ?? [], reasons: [] });
    }
    // The checks run on the merge commit, whatever the review left checked out.
    if (!git(["checkout", "--quiet", "--force", "--detach", mergedCommit]).ok) {
      setState(session, { status: "queued" });
      failedAfterReview(session, owners, source, tree);
      return { sessionId: session.id, result: "failed", detail: "the merge could not be checked out" };
    }
  }

  const changed = git(["diff", "--name-only", "--ignore-submodules=none", `${before}`, "HEAD"]);
  const lockChanged = changed.ok && changed.value.stdout.split("\n").some((line) => line.trim() === "package-lock.json");
  if (mode !== "mock" && existsSync(join(path, "package-lock.json")) && (lockChanged || !existsSync(join(path, "node_modules")))) {
    const install = await runner({ projectId, cwd: path, command: "npm", args: ["ci", "--prefer-offline", "--no-audit", "--no-fund"], timeoutMs: INSTALL_TIMEOUT_MS });
    if (install.status !== 0) {
      logger.warn("npm ci failed in the integration worktree", { ...context, status: install.status });
    }
  }

  const checks = INTEGRATION_CHECKS;
  let linted = false;
  const checked: string[] = mode === "mock" ? [] : ["the owners' review of the merge passed"];
  for (const check of checks) {
    if (!hasScript(path, check.script, deps)) {
      checked.push(`${check.label}: the project has no ${check.script} script`);
      continue;
    }
    linted ||= check.script === "lint";
    const started = Date.now();
    const timing = { ...context, check: check.label, startedAt: new Date(started).toISOString() };
    logger.info("integration checks started", timing);
    const result = await whileCheckRuns({ projectId, sessionId: session.id, check: (check.script === "test" ? "tests" : check.script) as CheckName, of: "merge" }, () => runner({ projectId, cwd: path, command: "npm", args: check.args, timeoutMs: check.timeoutMs }));
    const ended = Date.now();
    // No output: only how long it took and how it ended.
    const finished = { ...timing, endedAt: new Date(ended).toISOString(), durationMs: ended - started, exitStatus: result.status, timedOut: result.timedOut };
    logger.info("integration checks finished", finished);
    if (result.timedOut || result.status !== 0) {
      restore();
      const output = result.timedOut ? checkTimeoutMessage(check.timeoutMs) : summarizeCheckOutput(`${result.stdout}\n${result.stderr}`.trim());
      logger.warn("integration checks failed", finished);
      return handBack(session, "checks_failed", `The ${check.label} failed after merging with the other accepted work.\n${output}`, deps, path);
    }
    checked.push(`${check.label} passed`);
  }

  // A review of finished work that ended during this merge can have left something for a person, after what was approved
  // before had been relied on above. Nothing is awaited between this and the move of the branch.
  const unanswered = tree ? holdForUnanswered(session) : undefined;
  const lateYes = unanswered ? mergeYeses(projectId, { sessionId: session.id, commit: source, tree, base: before }) : new Set<string>();
  const late = boundReasons(unanswered?.reasons ?? [], { sessionId: session.id, commit: source }).filter((reason) => !lateYes.has(reason.fingerprint) && !(carried && shownAlready(reason, carried.shown.filter(isHoldReason))));
  if (tree && late.length) {
    restore();
    return holdForOwner(session, tree, late, source, owners, unanswered!.concerns, undefined, before);
  }
  // The app's entry for this merge, in a commit on top of it made from stored objects only (lib/records/write.ts), so
  // the branch moves to the merge and its entry at once. Only files the app writes differ between the two.
  if (mode !== "mock") {
    // The checks ran the branch's own scripts, which can write a grafts or shallow file that changes the history the
    // record writer reads (which entries landed, what came in by hand): looked for again, and nothing moves while one is there.
    const after = findMergeOverrides({ projectId, cwd: path, mode });
    if (!after.ok || after.found.length) {
      restore();
      const refused = refuseMerge(session, after, getProjectIntegrationState(projectId).note);
      failedAfterReview(session, owners, source, tree);
      return refused;
    }
  }
  // The branch as merged is the merge's second parent (`--no-ff`); the branch ref itself can have moved during the checks.
  // History as the commits have it: an agent can write a grafts file at any time, also after the look above.
  const historyGit = recordsGit(projectId, path, mode);
  // Where nothing was combined, the tip is some other session's merge or commit, and is not put on record as this one's.
  const combined = mode === "mock" || mergedCommit !== before;
  const mergedBranchTip = mode === "mock" || !combined ? undefined : historyGit(["rev-parse", "--verify", `${mergedCommit}^2^{commit}`])?.trim();
  const facts: MergeFacts = combined
    ? { kind: "app", mergeCommit: mergedCommit, before, branchTip: mergedBranchTip, checks: checked, keptBoth, changed: changedFiles(historyGit, before, mergedCommit!) }
    : { kind: "app", before, checks: checked, alreadyIn: { ...(broughtInBy ? { broughtInBy } : {}), ...(acceptedCommit ? { acceptedCommit } : {}), ...(workCommit ? { workCommit } : {}) } };
  const records = mode === "mock" ? undefined : startRecords({ projectId, git: historyGit, before, mergeCommit: mergedCommit!, session, facts });
  const newHead = records?.target ?? mergedCommit;
  const intent: MergeIntent = {
    sessionId: session.id,
    attemptId,
    savedAt: new Date().toISOString(),
    before,
    ...(newHead ? { target: newHead } : {}),
    combined,
    ...(combined && mergedCommit ? { mergeCommit: mergedCommit } : {}),
    ...(broughtInBy ? { broughtInBy } : {}),
    ...(acceptedCommit ? { acceptedCommit } : {}),
    summary: broughtInBy ? `${session.id} was in ${INTEGRATION_BRANCH} already` : `Merged ${session.id} into ${INTEGRATION_BRANCH}`,
    outcome: `${broughtInBy ? `A person accepted commit ${acceptedCommit!.slice(0, 12)}${workCommit !== acceptedCommit ? `, which holds the work the app had asked about before, ${workCommit!.slice(0, 12)}` : ""}. ${broughtInBy.slice(0, 8)} had brought ${workCommit !== acceptedCommit ? "that work" : "it"} in; nothing was combined` : keptBoth.length ? `Kept both sides' additions in ${keptBoth.join(", ")}` : "Clean merge"}; type check${linted ? ", lint check" : ""} and tests passed${mergedCommit ? ` (${mergedCommit.slice(0, 8)})` : ""}.`,
    ...(beforeMain.length ? { waits: { ruleId: mustAskRule(beforeMain), outcome: describeMustAsk(beforeMain), ...(mergedCommit ? { commit: mergedCommit } : {}) } } : {}),
    ...(owners ? { owners } : {}),
    ...(carried ? { carried: carried.decisionId } : {})
  };
  if (mode !== "mock") {
    // A person's no given meanwhile (decision 0066, "One rule for every no"): looked at once more, in the same write as
    // the intent below, so that no merge that holds an open no, or other work a person said no to, goes in. A no given
    // after this write finds the session merging and is carried out by an undo once the merge is recorded (`carryOutNo`).
    // Every look at git is made before that write, never inside it (L-c of the review of dca3858e): in the write, a no
    // written since that look only makes the merge wait for its next try.
    const open = openNoIn(projectId, newHead!, before, mode);
    const looked = open ? { sessionId: open.sessionId, held: open.commit } : heldWorkIn(projectId, session.id, newHead!, mode, true);
    const sure = !looked || surelyContains(projectId, newHead!, looked.held, mode);
    const seen = new Set(noKeys(projectId));
    const refused = inWriteTransaction(() => {
      const found = looked ?? (noKeys(projectId).some((key) => !seen.has(key)) ? { sessionId: "", held: "" } : undefined);
      if (!found) writeMetadataValue(integrationIntentKey(projectId), JSON.stringify(intent));
      return found;
    });
    // Where git could not tell (a timeout, history it could not read), or a no came meanwhile, nobody is told that the work
    // contains work a person said no to: it stays queued, said so, and is tried again, less often after three such tries.
    if (refused && (!sure || !refused.sessionId)) {
      restore();
      records?.settle(false);
      return couldNotCheckNoes(session, context, sure);
    }
    if (refused) {
      restore();
      records?.settle(false);
      logger.info("integration did not move the branch: a person said no to work the merge holds", { ...context, refusedSessionId: refused.sessionId });
      if (refused.sessionId !== session.id) return holdRefusedCarry(session, refused, source);
      setState(session, { status: "awaiting_review", heldTree: undefined, message: "A person said no to this work while it was being combined. Nothing of it was added." });
      refreshBranchState(projectId);
      return { sessionId: session.id, result: "held" };
    }
    deps.interrupt?.("before-move");
    // Moves the branch only if it is still where the merge started, and only to the commit that was reviewed and tested
    // (or the app's record commit on top of it).
    const ref = `refs/heads/${INTEGRATION_BRANCH}`;
    const symbolic = git(["symbolic-ref", "--quiet", ref]).ok;
    const moved = symbolic ? undefined : git(["update-ref", "--no-deref", ref, newHead!, before]);
    if (moved?.ok) deps.interrupt?.("after-move");
    records?.settle(Boolean(moved?.ok));
    if (!moved?.ok) {
      writeMetadataValue(integrationIntentKey(projectId), "");
      return setAside(
        session,
        `Accepted work was not combined: ${INTEGRATION_BRANCH} could not be moved after the checks`,
        symbolic ? `${INTEGRATION_BRANCH} became a symbolic ref while the merge was checked.` : `git did not move ${INTEGRATION_BRANCH} from the commit the merge started at (${before.slice(0, 8)}).`,
        `Look at ${INTEGRATION_BRANCH} in the project's shared checkout now: the next try starts from whatever it holds, without a review of what was added to it.`
      );
    }
    deps.interrupt?.("after-records");
  }
  finishMerge(session, intent, mode, deps);
  logger.info("session merged into the integration branch", { ...context, mergedCommit: broughtInBy ?? mergedCommit, ...(broughtInBy ? { alreadyIn: true, acceptedCommit, workCommit } : {}), waitsBeforeMain: beforeMain.length });
  emitDispatchEvent(projectId, "integrated");
  return { sessionId: session.id, result: "merged" };
}

/**
 * A move of rf/integration the app is about to make, saved before it moves the branch (`integrationIntentKey`): which
 * session, from which commit to which, and everything it records once the move is done. Only the app writes it, in its
 * database, which the project's agents cannot reach.
 */
interface MergeIntent {
  sessionId: string;
  /** The try of the session that saved it (`IntegrationState.attemptId`). */
  attemptId?: string;
  /** When it was saved; a kept move ends 30 days later. */
  savedAt?: string;
  before: string;
  /** Where rf/integration moves: the app's records commit, or its merge, or `before` when nothing was combined. */
  target?: string;
  combined: boolean;
  /** The merge the app made; absent when nothing was combined. */
  mergeCommit?: string;
  broughtInBy?: string;
  acceptedCommit?: string;
  summary: string;
  outcome: string;
  waits?: { ruleId: string; outcome: string; commit?: string };
  /** What the owners said about exactly the merge that was made (`IntegrationState.mergeOwners`, decision 0066). */
  owners?: MergeOwners;
  /** The question whose yes to an earlier result of this commit carried it into this merge (`carriedYes`); recorded as used, also when resumed. */
  carried?: string;
  /** While rf/integration cannot be read after this move: since when, and when the notice was last raised. */
  unreadableSince?: string;
  unreadableToldAt?: string;
}

/** Where a test stands in for the app stopping, between saving what it is about to do and recording the session as merged. */
export type IntegrationStop = "before-move" | "after-move" | "after-records" | "after-state" | "before-kept-write" | "after-kept";

/**
 * Records the session as merged once rf/integration holds the intent's target, and then forgets the intent. `resumed`:
 * at a later run (`resumeInterruptedMerge`), when the session's holds and requests are left as they are.
 */
function finishMerge(session: Session, intent: MergeIntent, mode: GitRuntimeMode, deps: Pick<IntegrationDeps, "interrupt">, again = "", resumed = false): void {
  const projectId = session.projectId;
  // What a later carried acceptance may compare against: rf/integration only where a merge of the app left it (with the
  // app's record commit on top).
  if (mode !== "mock" && intent.combined && intent.target) writeMetadataValue(integrationHeadKey(projectId), intent.target);
  const recorded = { status: "merged" as const, mergedCommit: intent.broughtInBy ?? intent.mergeCommit, mergeMadeByApp: !intent.broughtInBy && Boolean(intent.mergeCommit), acceptedCommit: intent.acceptedCommit, ...(intent.owners ? { mergeOwners: intent.owners } : {}), ...(intent.carried ? { carriedYes: [...(getSessionById(session.id)?.integrationState?.carriedYes ?? []), intent.carried].slice(-MAX_CARRIED_YESES) } : {}) };
  // Resumed, it clears no hold and no request: what a person asked for stays, whatever the try it records had passed.
  // Otherwise the hold is used up: a yes to it counts once (lib/must-ask/spent.ts).
  setState(session, resumed ? recorded : { ...recorded, message: undefined, reviewRequests: undefined, heldTree: undefined, unchecked: undefined, personMustAccept: undefined, reacceptanceRequired: undefined, personNo: undefined, mustAskHeld: undefined, heldSince: undefined });
  if (!resumed) withdrawReviewQuestions(projectId, session.id);
  if (mode !== "mock") deps.interrupt?.("after-state");
  // Where nothing was combined, the commit the push goes by stays the last one the app itself merged and checked.
  countAsMerged(session, intent.combined ? intent.target : getProjectIntegrationState(projectId).head);
  recordAutopilotEvent({ projectId, ruleId: "session_acceptance", kind: "automatic", summary: intent.summary, outcome: `${intent.outcome}${again}`, refs: { sessionId: session.id } });
  if (intent.waits) {
    // Not asked now: the door to main asks once a day about everything that waits there.
    recordAutopilotEvent({ projectId, ruleId: intent.waits.ruleId as Parameters<typeof recordAutopilotEvent>[0]["ruleId"], kind: "blocked", summary: `Combined ${session.id}; it waits before main for the owner's yes`, outcome: intent.waits.outcome, refs: { sessionId: session.id, ...(intent.waits.commit ? { commit: intent.waits.commit } : {}) } });
  }
  if (mode !== "mock") writeMetadataValue(integrationIntentKey(projectId), "");
}

function toIntent(value: Partial<MergeIntent> | undefined): MergeIntent | undefined {
  return isSavedMove(value) ? (value as MergeIntent) : undefined;
}

function parseIntent(raw: string): MergeIntent | undefined {
  try {
    return toIntent(JSON.parse(raw) as Partial<MergeIntent>);
  } catch {
    return undefined;
  }
}

/** A kept move as stored: the move, and a person's or the owner's no to its session's work once written. */
type KeptIntent = MergeIntent & Pick<KeptMove, "no">;

/** The kept moves (`integrationKeptIntentsKey`); an entry that cannot be read is left out, and said so in the log. */
function readKeptIntents(projectId: string): KeptIntent[] {
  const raw = readMetadataValue(integrationKeptIntentsKey(projectId));
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    list = undefined;
  }
  const entries = Array.isArray(list) ? list : [];
  const kept = entries.flatMap((entry) => {
    const intent = toIntent(entry as Partial<MergeIntent>);
    return intent ? [intent as KeptIntent] : [];
  });
  if (!Array.isArray(list) || kept.length !== entries.length) logger.warn("kept moves of the integration branch could not all be read", { projectId, read: kept.length });
  return kept;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Says that combining stopped because rf/integration cannot be read after a move the app made. One notice for each such
 * move, with the move in its title; while the branch stays unreadable it is raised again at most once a day (`due`,
 * `resumeInterruptedMerge`), also after a person closed it, and it says since when it lasts.
 */
function noteUnreadableAfterMove(projectId: string, intent: MergeIntent, since: string): void {
  // Plain words for a person who does not program; the step's short id keeps one notice for each move.
  createAttentionItem({
    projectId,
    severity: "warning",
    title: `Combining accepted work is paused: the app cannot read the combined work (step ${intent.target?.slice(0, 12)})`,
    detail: `The app was adding the work of ${intent.sessionId} to the combined work, where accepted work waits before it goes live, and it stopped before it recorded that. Since ${since} it cannot read the combined work in the project's copy of the code, so it cannot tell whether that step landed, and it could not put the step back by itself. Nothing is lost: what it was about to record is kept, and it looks again at each run. Until then it combines nothing more, and nothing of the combined work goes live. While this lasts, this notice comes back at most once a day.`,
    recommendation: "Tell the person who looks after the server: the combined work in the project's copy of the code is missing or broken. Once the app can read it again, it finishes by itself and changes nothing it cannot check.",
    link: `/projects/${projectId}`
  });
}

/** First-parent steps read to tell whether a commit is on a line. */
const MAX_LINE_STEPS = 5000;
/** Kept moves above this many: those whose merge main on GitHub holds are left out, only to keep the list short. */
const MAX_KEPT_MOVES = 50;

/**
 * Says that a merge the app made is on rf/integration and was not recorded as its session's. Raised only together with
 * the write that keeps the move, in one transaction, and never again for it, so a notice a person closed stays closed.
 */
function noteUnrecordedMerge(projectId: string, session: Session, intent: MergeIntent): void {
  createAttentionItem({
    projectId,
    severity: "info",
    title: `The app's merge of ${session.id} was not recorded as the session's`,
    detail: `The app added the work of ${session.id} to the combined work, where accepted work waits before it goes live, and stopped before it recorded that. When it looked again, the combined work or the session had changed since, so it changed nothing about ${session.id}. The app still counts that step as its own when it decides what may go live. If a person later keeps that work out or sends it back, or the session is stopped, the app takes the step out of the combined work by itself, and nothing after it goes live before that. A session that still waits to be combined is combined again as usual. Nothing to do.`,
    link: `/projects/${projectId}/sessions/${session.id}`
  });
}

/**
 * Settles the moves of rf/integration the app saved and did not record: the one a run left when it stopped (the app
 * restarted, or the run threw), and the kept ones (`integrationKeptIntentsKey`). Runs at the start of each run, before
 * anything else moves the branch, and before a session is queued again outside a run (`enqueueIntegration`).
 *
 * A saved move is finished only for the very try that made it (`attemptId`, the session still merging, or set as merged
 * by that move and not yet counted) and only when rf/integration is exactly at its target; finishing clears no hold.
 * Anything else changes nothing about the session: the move is kept (`integrationKeptIntentsKey`). It is a merge the app
 * built, reviewed and checked, so the door to main counts it as the app's (`keptMoveCounts`, lib/must-ask/main-door.ts),
 * with no end in time; a notice says so once, raised with the write that keeps it, when its merge is on rf/integration's
 * first-parent line. A no to the session's work after that (a person's or the owner's keep-out or send-back,
 * `markKeptNo`, or the session stopped, written here) is kept on the move; while its merge is on rf/integration with no
 * undo of the app's after it, the app asks its undo (`applyRequestedReverts`, which runs next) to take out exactly that
 * merge, whenever that is so and no request waits, until one gave up after its tries; the door refuses it until then.
 * The list is read again and changed in one immediate transaction.
 * It is shortened only above `MAX_KEPT_MOVES`, by the moves whose merge main on GitHub holds. History is read with
 * grafts and replacements off, and nothing is read from it while the checkout has merge overrides (`findMergeOverrides`).
 *
 * When rf/integration cannot be read and a run left a move, the app creates the branch at that move's target if no
 * branch of that name exists (the commit it reviewed and checked) and says so; otherwise a notice says that combining is
 * paused (`noteUnreadableAfterMove`), and false: the move is kept for the next run, and the run stops.
 */
function resumeInterruptedMerge(projectId: string, deps: Pick<IntegrationDeps, "mode" | "interrupt">): boolean {
  const mode = resolveGitMode(deps.mode);
  const key = integrationIntentKey(projectId);
  const keptKey = integrationKeptIntentsKey(projectId);
  const raw = readMetadataValue(key);
  const keptRaw = readMetadataValue(keptKey);
  if ((!raw && !keptRaw) || mode === "mock") return true;
  const ofThisProject = (intent: MergeIntent) => {
    const session = getSessionById(intent.sessionId);
    return session?.projectId === projectId ? session : undefined;
  };
  let pending = raw ? parseIntent(raw) : undefined;
  if (raw && !pending) logger.warn("an interrupted move of the integration branch was not finished", { projectId, why: "the saved intent could not be read" });
  if (pending && !ofThisProject(pending)) {
    logger.warn("an interrupted move of the integration branch was not finished", { projectId, sessionId: pending.sessionId, why: "its session is not this project's" });
    pending = undefined;
  }
  if (raw && !pending) writeMetadataValue(key, "");
  const cwd = projectCheckoutPaths(getSystemSettings().sourceCodeRoot, projectId).sharedRepoPath;
  const git = (args: string[]) => runGit({ projectId, cwd, args: [...TRUE_HISTORY_CONFIG, "--no-replace-objects", ...args], mode, timeoutMs: GIT_TIMEOUT_MS, env: { GIT_GRAFT_FILE: "/dev/null" } });
  const ref = `refs/heads/${INTEGRATION_BRANCH}`;
  const readCommit = (rev: string) => {
    const read = git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
    const id = read.ok ? read.value.stdout.trim() : "";
    return isCommitId(id) ? id : undefined;
  };
  let tip = readCommit(ref);
  let putBack = false;
  if (!tip && pending) {
    // Only where no branch of that name exists (an empty old value), and only at the commit the app reviewed and checked.
    // A symbolic ref to a missing branch is a name that exists: git 2.47 (the app's image) would still replace it with an
    // empty old value, where newer git refuses. So git must say it is no symbolic ref (`--quiet` ends with 1) first.
    const symbolic = git(["symbolic-ref", "--quiet", ref]);
    const plain = !symbolic.ok && symbolic.completed?.status === 1;
    putBack = plain && git(["update-ref", "--no-deref", ref, pending.target!, ""]).ok;
    if (putBack) {
      tip = readCommit(ref);
      logger.warn("the integration branch was missing; the app created it again at the commit it had moved it to", { projectId, sessionId: pending.sessionId, target: pending.target });
      createAttentionItem({
        projectId,
        severity: "info",
        title: "The app put back the combined work",
        detail: `The combined work, where accepted work waits before it goes live, was missing from the project's copy of the code. The app had just added the work of ${pending.sessionId}, which it had reviewed and checked, and stopped before it recorded that. It put the combined work back as it was after that step. Nothing to do.`,
        link: `/projects/${projectId}`
      });
    }
  }
  if (!tip) {
    if (!pending) return true;
    logger.warn("an interrupted move of the integration branch waits: the branch could not be read", { projectId, sessionId: pending.sessionId });
    // Once for this move, and again at most once a day while it lasts; noted on the saved move with the notice, in one write.
    const now = new Date().toISOString();
    const since = pending.unreadableSince ?? now;
    const due = !pending.unreadableToldAt || !(Date.now() - Date.parse(pending.unreadableToldAt) < DAY_MS);
    const waiting = pending;
    inTransaction(() => {
      writeMetadataValue(key, JSON.stringify({ ...waiting, unreadableSince: since, ...(due ? { unreadableToldAt: now } : {}) }));
      if (due) noteUnreadableAfterMove(projectId, waiting, since);
    });
    return false;
  }
  // Whether `commit` is on the first-parent line of `of`; undefined when that cannot be told, or the checkout has merge overrides.
  let overrides: MergeOverrides | undefined;
  const onLine = (commit: string, of: string | undefined): boolean | undefined => {
    if (!of) return undefined;
    overrides ??= findMergeOverrides({ projectId, cwd, mode });
    if (!overrides.ok || overrides.found.length) return undefined;
    if (commit === of) return true;
    const listed = git(["rev-list", "--first-parent", `--max-count=${MAX_LINE_STEPS + 1}`, `${commit}..${of}`]);
    const steps = listed.ok ? listed.value.stdout.split("\n").filter(Boolean) : undefined;
    if (!steps || steps.length > MAX_LINE_STEPS) return undefined;
    return steps.length > 0 && readCommit(`${steps.at(-1)}^1`) === commit;
  };
  const recordedAs = (intent: MergeIntent, session: Session) => {
    const state = session.integrationState;
    return state?.status === "merged" && state.mergedCommit === (intent.broughtInBy ?? intent.mergeCommit) && getProjectIntegrationState(projectId).mergedSessionIds.includes(session.id);
  };
  const kept = readKeptIntents(projectId);
  let added: { move: MergeIntent; session: Session; onLine: boolean } | undefined;
  if (pending) {
    const session = ofThisProject(pending)!;
    const state = session.integrationState;
    const sameTry = Boolean(pending.attemptId) && state !== undefined && state.attemptId === pending.attemptId && (state.status === "merging" || (state.status === "merged" && state.mergedCommit === (pending.broughtInBy ?? pending.mergeCommit)));
    if (sameTry && tip === pending.target && !recordedAs(pending, session)) {
      const again = ` Recorded at the app's next run: it had stopped after moving ${INTEGRATION_BRANCH} to ${pending.target?.slice(0, 12)} and before recording this.${putBack ? " The branch was missing then, and the app created it again at that commit." : ""}`;
      finishMerge(session, pending, mode, deps, again, true);
      logger.info("finished recording a move of the integration branch the app made before it stopped", { projectId, sessionId: session.id, target: pending.target });
      emitDispatchEvent(projectId, "integrated");
    } else if (!recordedAs(pending, session)) {
      const { unreadableSince: _since, unreadableToldAt: _told, ...move } = pending;
      added = { move, session, onLine: Boolean(move.mergeCommit) && onLine(move.mergeCommit!, tip) === true };
      logger.info("an interrupted move of the integration branch is kept; its session is left as it is", { projectId, sessionId: session.id, target: move.target, sameTry, atTarget: tip === move.target });
    }
  }
  // What git says, read before the write below: whether each merge is on rf/integration's first-parent line, with an undo
  // of the app's after it there that puts back what it changed (`clearingUndos`, as the door counts it), and, only to keep
  // the list short, whether main on GitHub holds it.
  const merges = [...new Set([...kept, ...(added ? [added.move] : [])].flatMap((move) => (move.mergeCommit ? [move.mergeCommit] : [])))];
  const githubMain = kept.length > MAX_KEPT_MOVES ? mainOnGitHub(projectId, mode) : undefined;
  const facts = new Map<string, { here: boolean; undone: boolean; inMain: boolean }>();
  const here = new Map(merges.map((merge) => [merge, onLine(merge, tip) === true]));
  // `onLine` above has looked for merge overrides: with any, nothing is read from history.
  const trusted = overrides?.ok === true && overrides.found.length === 0;
  const undos = trusted ? clearingUndos(projectId, merges, mode) : new Map<string, string[]>();
  for (const merge of merges) {
    const inMain = Boolean(githubMain) && trusted && git(["merge-base", "--is-ancestor", merge, githubMain!]).ok;
    facts.set(merge, { here: here.get(merge)!, undone: (undos.get(merge) ?? []).some((undo) => undo === NOTHING_TO_UNDO || onLine(undo, tip) === true), inMain });
  }
  // The list read again and changed in one transaction, so that a no or a move another process wrote meanwhile stays.
  deps.interrupt?.("before-kept-write");
  inWriteTransaction(() => {
    const before = readMetadataValue(keptKey) ?? "";
    const list = readKeptIntents(projectId).filter((move) => !(move.mergeCommit && facts.get(move.mergeCommit)?.inMain));
    let note: (() => void) | undefined;
    if (added && !list.some((entry) => entry.sessionId === added.move.sessionId && entry.target === added.move.target)) {
      const { move, session } = added;
      list.push({ ...move, savedAt: move.savedAt ?? new Date().toISOString() });
      // Once, with the write that keeps the move.
      if (added.onLine) note = () => noteUnrecordedMerge(projectId, session, move);
    }
    for (const move of list) {
      move.no ??= keptNo(move) && { at: new Date().toISOString(), why: STOPPED };
      const fact = move.mergeCommit ? facts.get(move.mergeCommit) : undefined;
      // A no whose merge is on rf/integration and not undone after it there: the app's undo takes out exactly that merge.
      // Asked whenever that is so and no request waits, until an undo of it gave up after its tries (askUndo).
      const no = keptNo(move);
      if (no && fact?.here && !fact.undone && askUndo(projectId, `kept-move:${move.sessionId}:${move.mergeCommit}`, move.mergeCommit!, `The app's merge of ${move.sessionId} (${move.mergeCommit!.slice(0, 12)}), made before it stopped and kept since; ${no.why}.`, tip!)) {
        logger.info("the app asked its undo to take a kept merge out of the integration branch", { projectId, sessionId: move.sessionId, mergeCommit: move.mergeCommit, why: no.why });
      }
    }
    const next = list.length ? JSON.stringify(list) : "";
    if (next === before) return;
    writeMetadataValue(keptKey, next);
    note?.();
  });
  deps.interrupt?.("after-kept");
  if (pending) writeMetadataValue(key, "");
  return true;
}

/** Puts the session on the project's list of merged ones. */
function countAsMerged(session: Session, head: string | undefined, status: IntegrationBranchState["status"] = "merging"): void {
  const previous = getProjectIntegrationState(session.projectId);
  saveProjectIntegrationState(session.projectId, {
    status,
    mergedSessionIds: previous.mergedSessionIds.includes(session.id) ? previous.mergedSessionIds : [...previous.mergedSessionIds, session.id],
    queuedSessionIds: queuedSessions(session.projectId).map((entry) => entry.id),
    head,
    note: previous.note
  });
}


/** What the answers to a held merge lead to, in plain words. */
const FOLLOWS = {
  text: "If you send it back, an agent works on the points above, and the finished work needs a yes again before anything of it is combined. If you keep it out, nothing of it is combined, and it needs a yes again before it can be.",
  sendBack: "An agent works on the points above. The finished work needs a yes again before it is combined.",
  keepOut: "Nothing of this work is combined. It needs a yes again before it can be."
};

const namedFiles = (list: string[]): string => {
  const { files, omitted } = cleanFileList(list);
  return `${files.join(", ")}${omitted ? `, and ${omitted} more` : ""}`;
};

/**
 * Why rf/integration on GitHub cannot be taken to have a commit; undefined when it has it. Agents can write the shared
 * checkout and not GitHub's branch. It is no proof of who merged: what an agent wrote is pushed with the app's next merge
 * (docs/security/threat-model.md, gap 24).
 */
function notOnGitHub(projectId: string, commit: string, mode: GitRuntimeMode): string | undefined {
  const unread = `the app could not read ${INTEGRATION_BRANCH} on GitHub`;
  const parent = getParentRepositoryByProjectId(projectId);
  const actor = autopilotActorUserId(projectId);
  const authorization = parent && actor ? getGithubAuthorization(actor, parent.githubOrg) : undefined;
  if (!parent || !authorization) return `${unread}: it has no GitHub connection for the project's organisation`;
  const result = isOnGitHub({ projectId, githubOrg: parent.githubOrg, githubRepoName: parent.githubRepoName, branch: INTEGRATION_BRANCH, commit, accessToken: authorization.accessToken, mode });
  if (!result.ok) return `${unread}, or it is not there`;
  if (result.value === true) return undefined;
  const id = commit.slice(0, 12);
  if (!result.value) return `${INTEGRATION_BRANCH} on GitHub does not have the commit ${id}`;
  return `${INTEGRATION_BRANCH} on GitHub has only a copy of ${id} without ${namedFiles(result.value.leftOut)}, which the app does not push and the operator applies to ${parent.defaultBranch} (this clears once ${INTEGRATION_BRANCH} on GitHub has them)`;
}

/** The work waits for a person, out of the queue, so it is neither reviewed again nor in the way of other sessions. */
function holdForPerson(session: Session, tree: string, review: Extract<MergeReview, { verdict: "hold" }>): IntegrationOutcome {
  const projectId = session.projectId;
  // Marked when it is held, not when a person answers: a session resumed without an answer is held work too.
  setState(session, { status: "awaiting_review", heldTree: tree, message: review.summary.split("\n")[0].slice(0, 300), reviewRequests: review.concerns, personMustAccept: true, ...heldAgain(getSessionById(session.id)?.integrationState), ...NO_HANDBACK_INFO });
  refreshBranchState(projectId);
  // The same result can be held again, after "Keep it out" and a retry: an answered question is not an open one.
  const key = `integration_review:${session.id}:${tree}`;
  const follows = FOLLOWS;
  // The commit it is about, stored with the question: a no holds for it (lib/must-ask/held-noes.ts).
  const commit = getSessionById(session.id)?.integrationState?.triedCommit;
  for (let round = 0; ; round += 1) {
    const { item, created } = requestDecision({
      projectId,
      dedupeKey: round ? `${key}:${round}` : key,
      title: "Finished work waits for you before it is combined",
      question: "The app did not combine this finished work with the rest yet: the owners' look at the combined result needs you. What should happen?",
      context: `${review.summary}\n\n${follows.text}`,
      details: `Session ${session.id}, branch ${handBackBranch(session)}, merge result ${tree.slice(0, 12)}.`,
      options: [
        { id: "send_back", label: "Send it back", description: follows.sendBack },
        { id: "keep_out", label: "Keep it out", description: follows.keepOut }
      ],
      ruleId: "owner_review",
      link: `/projects/${projectId}/sessions/${session.id}`,
      action: { type: "integration_review", sessionId: session.id, tree, noYes: true, ...(commit && isCommitId(commit) ? { commit } : {}) }
    });
    // An open question of older code under the same key offers a yes: it is withdrawn, and this one, which offers none,
    // takes its place (so that requeueOldHolds does not queue it again).
    if (!created && item.status === "open" && item.decision?.action.type === "integration_review" && !item.decision.action.noYes) {
      withdrawDecision(projectId, item.decision.dedupeKey);
      continue;
    }
    if (created || item.status === "open") {
      break;
    }
  }
  logger.info("integration waits for a person", { projectId, sessionId: session.id });
  recordAutopilotEvent({
    projectId,
    ruleId: "owner_review",
    kind: "blocked",
    summary: `Did not combine ${session.id} into ${INTEGRATION_BRANCH}`,
    outcome: review.summary,
    refs: { sessionId: session.id }
  });
  return { sessionId: session.id, result: "held" };
}

/**
 * What the owners said about exactly this merge: their answers now, and, for owners not asked again, the finished-work
 * review where it was of this very commit and result. `verdict` is decided by the caller from the review, never from words.
 */
function ownersOfMerge(session: Session, decisions: readonly OwnerDecisionSummary[], at: { before: string; tree: string; commit: string; verdict: MergeOwners["verdict"] }): MergeOwners {
  const record = getSessionById(session.id)?.reviewRecord;
  const exact = record && record.commit === at.commit && record.tree === at.tree && record.from === at.before && !record.recheck ? record : undefined;
  const asked = new Set(decisions.map(({ ownerName }) => ownerName));
  // The merge's own review (askOwners, lib/integration-review.ts) showed them exactly this merge and names no commit judged:
  // its answers are of this commit and result. One that names another commit stays marked as such.
  const views = [...decisions.map((decision) => ownerViewOf(decision.judgedCommit === undefined ? { ...decision, judgedCommit: at.commit } : decision, at.commit)), ...(exact?.ownerViews ?? []).filter(({ ownerName }) => !asked.has(ownerName))];
  // "approved" only where every view approves and somebody looked: from this review, or the exact finished-work review.
  const approved = at.verdict === "approved" && views.length > 0 && views.every(({ decision }) => decision === "approve") && (decisions.length > 0 || Boolean(exact?.ownersApproved));
  return { commit: at.commit, tree: at.tree, base: at.before, verdict: at.verdict === "approved" && !approved ? "not_approved" : at.verdict, views };
}

/**
 * Held merges whose open question is of the separate kind of older code (decision 0066, "One place for a held merge"):
 * queued once, so that the merge is reviewed again and held in the new form, with every reason, for the day's question.
 * The old question stays open until that question shows the merge. A hold of the kind no yes answers is left as it is.
 */
function requeueOldHolds(projectId: string): void {
  for (const item of listAttentionItems({ projectIds: [projectId], status: "open" })) {
    const action = item.decision?.action;
    if (action?.type !== "integration_review" || action.noYes) continue;
    const session = getSessionById(action.sessionId);
    const state = session?.integrationState;
    if (session?.status !== "completed" || state?.status !== "awaiting_review" || state.heldTree !== action.tree || state.mustAskHeld?.tree === state.heldTree) continue;
    // Once per question, ever: the mark is written with the queueing, in one transaction, before any review starts, so
    // that a scan never starts a paid review again for the same old question.
    if (state.requeuedQuestions?.includes(item.id)) continue;
    getDb().transaction(() => {
      patchSession(session.id, { integrationState: { ...state, requeuedQuestions: [...(state.requeuedQuestions ?? []), item.id].slice(-MAX_REQUEUED_QUESTIONS) } });
      enqueueIntegration(session.id);
    })();
  }
}

/**
 * Work that brings in another session's work a person said no to (decision 0066): it does not wait for that work, whose
 * no stands. It is held with a reason no yes answers (`carries_refused`), so the day's question offers only "Send it back"
 * and "Not now", saying in plain words that it contains work the person said no to. Nothing asks its agent to rewrite
 * its branch; it is checked again by itself once that no is gone (`releaseWaiting`). The commit doubles as the hold's
 * result, since nothing was merged: no yes is ever given for it.
 */
function holdRefusedCarry(session: Session, carrier: { sessionId: string; held: string }, commit: string): IntegrationOutcome {
  const reason = boundReasons([holdReason("carries_refused", { detail: refusedCarryDetail(carrier.sessionId, carrier.held), salt: [carrier.held] })], { sessionId: session.id, commit });
  setState(session, { status: "awaiting_review", waitsFor: undefined, triedCommit: commit });
  logger.info("integration held work that contains work a person said no to", { projectId: session.projectId, sessionId: session.id, refusedSessionId: carrier.sessionId });
  // Nothing was combined: the hold names no merge result, only what it is (`NOT_COMBINED`).
  return holdForOwner(session, notCombined(commit), reason, commit, undefined, [REFUSED_CARRY_CONCERN(carrier.sessionId, carrier.held)]);
}

/** What the agent reads when a person sends back work that contains other work they said no to. Asks for no git change. */
export const REFUSED_CARRY_CONCERN = (sessionId: string, held: string) =>
  `This branch contains commit ${held} of session ${sessionId}, which a person said no to, so it cannot be combined while it contains that commit. Do not rewrite or rebase the branch's history. Say in your completion report which of your own changes depend on that session's work.`;

/** What a person reads of work that waits for other work it brings in, which is still asked about or reviewed. */
export const WAITS_FOR_CARRIED = (sessionId: string, what: readonly string[]) =>
  `It brings in work of session ${sessionId} that is still asked about or reviewed, so it is not added yet. If that work is allowed or added, this goes on by itself; if a person says no to it, you are asked about this work too, which cannot be allowed while it contains that work; if that session ends without an answer, this is judged with that work's reasons as its own. That work waits because: ${what.join(" ")}`;

/** What a person reads of work that waits for other work it brings in, which itself contains a refused part. */
export const WAITS_FOR_REFUSED_CARRIER = (sessionId: string) =>
  `It brings in work of session ${sessionId}, which contains a part that was kept out before, so it is not added yet. That work cannot be added while it contains that part. Once it is kept out or done again without it, this work is held by the same rule while it still contains that part, and you are asked about it.`;

/**
 * Holds work that brings in another session's waiting work, which is still asked about or reviewed (decision 0066). Its
 * own hold is written anew for its current commit: an older hold of it no longer counts or is asked about.
 */
function waitForCarried(session: Session, carrier: { sessionId: string; commit?: string; what: string[] }, commit: string): void {
  // The work it brings in contains a refused part itself: it waits for that, and once that work is kept out, this is held
  // by the same rule (`holdRefusedCarry`), never waiting for ever.
  const refused = getSessionById(carrier.sessionId)?.integrationState?.mustAskHeld?.effects.some(carriesRefused);
  setState(session, { status: "awaiting_review", heldTree: undefined, mustAskHeld: undefined, triedCommit: commit, waitsFor: { sessionId: carrier.sessionId, ...(carrier.commit ? { commit: carrier.commit } : {}), what: carrier.what, in: commit }, message: refused ? WAITS_FOR_REFUSED_CARRIER(carrier.sessionId) : WAITS_FOR_CARRIED(carrier.sessionId, carrier.what) });
  refreshBranchState(session.projectId);
}

/**
 * Work held because it brought in another session's waiting work (`waitsFor`): queued again once that work no longer
 * holds it up: it was combined or allowed, a person said no to it (then the next try holds this work for the person with
 * no yes, `holdRefusedCarry`), or its session ended without a no (then the next try judges this work with that work's
 * reasons, `endedWorkIn`). A held merge that turns out to bring in waiting work becomes such work too, its hold written
 * anew for its commit; of two with exactly the same commit, the older one is asked and this one waits (`heldWorkIn`).
 * Work held because it contains work a person said no to is tried again once that no is gone. Each session at most once
 * per `released`.
 */
function releaseWaiting(projectId: string, mode: GitRuntimeMode | undefined, released: Set<string>): void {
  for (const session of listSessionsForProject(projectId)) {
    const state = session.integrationState;
    if (session.status !== "completed" || state?.status !== "awaiting_review" || released.has(session.id)) continue;
    if (!state.waitsFor && state.heldTree && state.mustAskHeld?.commit && state.mustAskHeld.tree === state.heldTree) {
      const commit = state.mustAskHeld.commit;
      const carried = resolveGitMode(mode) === "mock" ? undefined : heldWorkIn(projectId, session.id, commit, mode);
      if (carried && !carried.no) waitForCarried(session, carried, commit);
      else if (!carried && resolveGitMode(mode) !== "mock" && state.mustAskHeld.effects.some(carriesRefused)) {
        released.add(session.id);
        enqueueIntegration(session.id);
      }
      continue;
    }
    if (!state.waitsFor || state.heldTree) continue;
    const still = heldWorkIn(projectId, session.id, state.waitsFor.in, mode);
    if (still && !still.no) continue;
    released.add(session.id);
    enqueueIntegration(session.id);
  }
}

/**
 * A hold of older code that did not store its commit: queued once, so that the hold gets it and the door to main can tell
 * which work it is. Until then the door treats it as contained in everything (`waitingWork`, lib/must-ask/main-door.ts).
 */
function requeueHoldsWithoutCommit(projectId: string): void {
  for (const session of listSessionsForProject(projectId)) {
    const state = session.integrationState;
    if (session.status !== "completed" || state?.status !== "awaiting_review" || !state.heldTree || state.reacceptanceRequired || state.requeuedForCommit || state.mustAskHeld?.commit || state.heldSince?.commit) continue;
    getDb().transaction(() => {
      patchSession(session.id, { integrationState: { ...state, requeuedForCommit: true } });
      enqueueIntegration(session.id);
    })();
  }
}

/** Old questions remembered per session; far more than one session ever has. */
const MAX_REQUEUED_QUESTIONS = 50;

/** Open questions of the separate kind about this session's merge: no longer the ones to answer. */
function withdrawReviewQuestions(projectId: string, sessionId: string): void {
  for (const item of listAttentionItems({ projectIds: [projectId], status: "open" })) {
    const action = item.decision?.action;
    if (action?.type === "integration_review" && action.sessionId === sessionId) withdrawDecision(projectId, item.decision!.dedupeKey);
  }
}

/** How long a merge held for the owner's yes, whose owners could not look at it, waits before they are asked again. */
const OWNERS_RETRY_MS = 20 * 3_600_000;

/**
 * Merges held for the owner's yes that an owner could not look at (`ownerMissing`): queued once a day, so that the owners
 * try again, also beside an owner who escalated it, until the person is asked (OWNERS_WAIT_DAYS from the first hold of
 * the commit). After that nothing is queued again without a change: the person's answer, or new work, queues it.
 */
function retryUnreviewedHolds(projectId: string, now = Date.now()): void {
  for (const session of listSessionsForProject(projectId)) {
    const state = session.integrationState;
    const held = state?.mustAskHeld;
    if (session.status === "completed" && state?.status === "awaiting_review" && held && state.heldTree === held.tree && ownerMissing(held) && !held.effects.some(answeredByNoYes) && now - Date.parse(state.updatedAt) >= OWNERS_RETRY_MS && !(now - Date.parse(state.heldSince?.since ?? "") >= OWNERS_WAIT_DAYS * 86_400_000)) enqueueIntegration(session.id);
  }
}

/** The first wait before a merge the app could not check is checked again; it doubles with each failure, up to a day. */
const UNCHECKED_RETRY_MS = 3_600_000;
/**
 * After this many failures in a row the person is told once, in a notice, and the work is in the day's question, with
 * only "Send it back" and "Not now" (decision 0066); the app keeps trying.
 */
export const UNCHECKED_NOTICE_AFTER = UNCHECKED_ASK_AFTER;

/**
 * Merges held because the app could not check everything about them ("unchecked", decision 0066): no yes answers that,
 * so the app checks them again by itself, an hour later at first and then less often, up to once a day.
 */
function retryUncheckedHolds(projectId: string, now = Date.now()): void {
  for (const session of listSessionsForProject(projectId)) {
    const state = session.integrationState;
    const held = state?.mustAskHeld;
    if (session.status !== "completed" || state?.status !== "awaiting_review" || !held || state.heldTree !== held.tree || !held.effects.some(isUnchecked)) continue;
    const failures = Math.max(1, state.unchecked?.failures ?? 1);
    if (now - Date.parse(state.updatedAt) >= Math.min(UNCHECKED_RETRY_MS * 2 ** (failures - 1), OWNERS_RETRY_MS)) enqueueIntegration(session.id);
  }
}

/**
 * One more failure in a row, told once to the person after UNCHECKED_NOTICE_AFTER of them. `afterReview`: of the same
 * commit and result after the owners approved it, which keeps counting only such failures.
 */
function countUnchecked(session: Session, previous: IntegrationState["unchecked"], afterReview = false): NonNullable<IntegrationState["unchecked"]> {
  const failures = (afterReview === Boolean(previous?.afterReview) ? (previous?.failures ?? 0) : 0) + 1;
  const unchecked = { failures, ...(previous?.noticed ? { noticed: true as const } : {}), ...(afterReview ? { afterReview: true as const } : {}) };
  if (failures >= UNCHECKED_NOTICE_AFTER && !unchecked.noticed) {
    createAttentionItem({
      projectId: session.projectId,
      severity: "warning",
      key: `integration-unchecked/${session.id}`,
      title: "The app could not check a piece of finished work",
      detail: afterReview
        ? `The app tried ${failures} times to check a piece of finished work before adding it, and could not. It keeps trying by itself, less often each time, and adds nothing meanwhile. You do not need to do anything now; if it still cannot, you are told again later.`
        : `The app tried ${failures} times to check a piece of finished work before adding it, and could not. It keeps trying by itself, less often each time, and adds nothing meanwhile. It is also in your daily question, where you can send it back to an agent or let it wait; it cannot be allowed until the app can check it.`,
      link: `/projects/${session.projectId}/sessions/${session.id}`
    });
    unchecked.noticed = true;
  }
  return unchecked;
}

/**
 * A try that failed after the owners approved exactly this commit and result (stored in `mergeOwners` before the checks),
 * which stays queued: counted, and after UNCHECKED_NOTICE_AFTER of them in a row the next try waits (`waitsAfterReview`).
 * An agent that changes the checkout during the checks so gets neither a paid review nor a try on every scan.
 */
function failedAfterReview(session: Session, owners: MergeOwners | undefined, commit: string, tree: string): void {
  const state = getSessionById(session.id)?.integrationState;
  if (owners?.verdict !== "approved" || owners.commit !== commit || owners.tree !== tree || state?.status !== "queued") return;
  setState(session, { status: "queued", unchecked: countUnchecked(session, state.unchecked, true) });
}

/** Whether a queued session waits after failures of the same commit and result after its review: an hour, doubling, up to once a day. */
function waitsAfterReview(session: Session, now: number): boolean {
  const state = session.integrationState;
  const failures = state?.unchecked?.afterReview ? state.unchecked.failures : 0;
  if (state?.status !== "queued" || failures < UNCHECKED_NOTICE_AFTER) return false;
  return now - Date.parse(state.updatedAt) < Math.min(UNCHECKED_RETRY_MS * 2 ** (failures - UNCHECKED_NOTICE_AFTER), OWNERS_RETRY_MS);
}

/** The queued sessions to try now, in their order. */
function dueSessions(projectId: string, now = Date.now()): Session[] {
  return queuedSessions(projectId).filter((session) => !waitsAfterReview(session, now));
}

/**
 * Holds a merge whose effect would take hold at once, before a deploy, for the owner's yes, with exactly the commit it
 * would combine, the result, and what the owners said about exactly that. It is not combined meanwhile; the owner is asked
 * in the day's one question about work that waits (raiseMainDoorQuestions, lib/must-ask/main-door.ts, decision 0062), and
 * when that day's question was answered already, in the next day's. After a yes it is queued and checked again.
 */
function holdForOwner(session: Session, tree: string, mustAsk: MustAskEffect[], commit: string, owners: MergeOwners | undefined, concerns: readonly string[] = [], earlier?: { day: string; different: string[] }, base?: string): IntegrationOutcome {
  const projectId = session.projectId;
  const said = describeMustAsk(mustAsk);
  // The owners' two days count from the first hold of this commit, whatever the merge result does; a new commit starts a
  // new count, and when the work was first held at all is kept and shown (decision 0066).
  const before = getSessionById(session.id)?.integrationState?.heldSince;
  const now = new Date().toISOString();
  const heldSince = { first: before?.first ?? now, commit, since: before?.commit === commit ? before.since : now };
  // Failures in a row to check everything about it: counted, and told once after UNCHECKED_NOTICE_AFTER of them.
  const previous = getSessionById(session.id)?.integrationState?.unchecked;
  const unchecked = mustAsk.some(isUnchecked) ? countUnchecked(session, previous) : undefined;
  setState(session, { status: "awaiting_review", heldTree: tree, heldSince, unchecked, mustAskHeld: { tree, effects: mustAsk, commit, ...(base && isCommitId(base) ? { base } : {}), ...(owners ? { owners } : {}), ...(earlier ? { earlier } : {}) }, message: "Waits for the owner's yes in the day's question.", reviewRequests: [...mustAsk.filter((effect) => !isHoldReason(effect)).map(({ what }) => `The project's owner decides this, and has not agreed to it: ${what}`), ...concerns], ...heldAgain(getSessionById(session.id)?.integrationState), ...NO_HANDBACK_INFO });
  refreshBranchState(projectId);
  // A question of its own, from older code, stays open until the day's question shows this merge (raiseFor,
  // lib/must-ask/main-door.ts), so that nothing drops out between them.
  logger.info("integration waits for the owner", { projectId, sessionId: session.id, effects: mustAsk.map(({ key: effect }) => effect) });
  recordAutopilotEvent({ projectId, ruleId: mustAskRule(mustAsk), kind: "blocked", summary: `Did not combine ${session.id} into ${INTEGRATION_BRANCH}`, outcome: said, refs: { sessionId: session.id } });
  return { sessionId: session.id, result: "held" };
}

/** How many carried yeses a session keeps, the newest: each counts for one merge. */
const MAX_CARRIED_YESES = 50;

/** It is accepted again as finished work before it is combined (`mayReaccept`: by whom), and no automatic acceptance stands in for that. */
const MUST_BE_REACCEPTED = { personMustAccept: true, reacceptanceRequired: true } as const;

export const ANSWER_NOT_CARRIED_OUT = `${NOT_FINISHED_START}. Nothing of it was carried out, and the same question is asked again.`;

/**
 * What became of a person's answer about held work: `done` only when it was carried out; `said` is true either way.
 * `held_no`: a no kept for its commit, carried out as soon as it can be (lib/must-ask/held-noes.ts).
 */
export type HeldAnswerOutcome = "allowed" | "sent_back" | "kept_out" | "held_no" | "not_waiting" | "not_offered" | "failed";
export interface HeldAnswer {
  done: boolean;
  outcome: HeldAnswerOutcome;
  said: string;
}

/**
 * The commit a person's answer about held work is about (decision 0066, "One rule for every no"): the one its question
 * stored; else the commit the app stored with the hold at the result shown (or, where it is still held there, with the
 * try that held it); else none. Never the tip of the session's branch, which its agent can point anywhere.
 */
function answeredCommit(session: Session, tree: string, given: string | undefined): string | undefined {
  if (given && isCommitId(given)) return given;
  const state = session.integrationState;
  const held = state?.mustAskHeld?.tree === tree ? state.mustAskHeld.commit : state?.heldTree === tree ? state.triedCommit : undefined;
  return held && isCommitId(held) ? held : undefined;
}

/**
 * A person's answer about held work (decision 0066). A yes lets the work be combined where it is still held at the result
 * shown, and ends a no about the same commit given before. A no ("Send it back", "Keep it out") is written for its commit
 * first, whatever became of the work since (`writeNo`), and then carried out where it can be (`carryOutNo`): "Keep it out"
 * starts no agent, "Send it back" gives the work to its agent.
 */
export async function answerIntegrationReview(sessionId: string, tree: string, optionId: string, deps: IntegrationDeps = {}, item?: AttentionItem, about?: HeldAbout): Promise<HeldAnswer> {
  const session = getSessionById(sessionId);
  const state = session?.integrationState;
  const waiting = Boolean(session && session.status === "completed" && state?.status === "awaiting_review" && state.heldTree === tree);
  // Offered by older code only: a statement that the work was merged by hand. It is no longer taken (decision 0066): the
  // same question is open again, without it.
  if (optionId === MERGED_BY_HAND) {
    if (!waiting) return { done: false, outcome: "not_waiting", said: "The work had changed since this question, so this answer could not be carried out for the version it was about." };
    if (item?.decision) reopenQuestion({ ...item, decision: { ...item.decision, options: item.decision.options.filter((option) => option.id !== MERGED_BY_HAND) } }, `integration_review:${session!.id}:${tree}`);
    return { done: false, outcome: "not_offered", said: "That answer is no longer offered; nothing was changed. The question is open again without it." };
  }
  // When the person answered, also where the answer is carried out later (`carryOutAnswers`): a yes ends only what is older.
  const answeredAt = (item ?? (about?.decisionId ? getAttentionItem(about.decisionId) : undefined))?.decision?.answer?.answeredAt;
  if (optionId === "allow") {
    // Work that contains work a person said no to is offered no yes, and takes none (decision 0066).
    if (waiting && state?.mustAskHeld?.tree === tree && state.mustAskHeld.effects.some(carriesRefused)) return { done: false, outcome: "not_offered", said: "This work contains work that was kept out before, so it cannot be allowed as it is. Nothing was changed." };
    // A later yes of a person to the same session ends the noes given before it, at that commit or one it contains (rule 3).
    const commit = session ? (about?.commit && isCommitId(about.commit) ? about.commit : waiting ? answeredCommit(session, tree, undefined) : undefined) : undefined;
    const ended = commit ? yesEndsNoes(session!.projectId, sessionId, commit, answeredAt, deps.mode) : [];
    // A part the app's undo took out already does not come back with the yes: git does not add a commit it holds again.
    const staysOut = ended.some((refusal) => refusal.undoneBy) ? ` ${PART_STAYS_OUT}` : "";
    if (!waiting) return { done: false, outcome: "not_waiting", said: `The work had changed since this question, so this answer could not be carried out for the version it was about.${staysOut}` };
    // The next try looks for the stored yes itself, and the review of the merge still runs.
    setState(session!, { status: "awaiting_review", heldTree: undefined, reviewRequests: undefined });
    return enqueueIntegration(sessionId, { front: true })
      ? { done: true, outcome: "allowed", said: `Allowed; the work is combined once it passes its review and checks.${staysOut}` }
      : { done: false, outcome: "failed", said: `Allowed, but the work could not be queued to be combined.${staysOut}` };
  }
  if (optionId !== "send_back" && optionId !== "keep_out") return { done: false, outcome: "not_offered", said: "Nothing was changed." };
  if (!session) return { done: false, outcome: "not_waiting", said: "The session is gone, so nothing of it can be added." };
  const fresh = noOfAnswer(session, tree, optionId, deps, item, about);
  // Written with the answer already (rule 5, `noesOfAnswer`): that very no is carried out, never written over, so that a
  // run of the integration worker carrying it out meanwhile is not undone; and once it was carried out, nothing is done twice.
  const same = (entry: { sessionId: string; commit: string; decisionId: string }) => Boolean(fresh?.decisionId) && entry.sessionId === fresh!.sessionId && entry.commit === fresh!.commit && entry.decisionId === fresh!.decisionId;
  const stored = fresh ? readHeldNoes(session.projectId).find(same) : undefined;
  if (fresh && !stored && readRefused(session.projectId).some(same)) return { done: true, outcome: "kept_out", said: "Your answer is carried out already." };
  // A newer answer about the same work, by the time it was given, wins: this older one is not carried out over it.
  if (fresh && newerNo(session.projectId, fresh)) return { done: true, outcome: "held_no", said: NEWER_NO_SAID };
  // The no written with the answer keeps what its undo would take out, which only the carrying out knows (`about.undo`).
  const written = stored && !stored.undo && fresh?.undo ? { ...stored, undo: fresh.undo } : stored;
  if (written && written !== stored) updateNo(session.projectId, written, { undo: written.undo });
  const no = written ?? fresh;
  // A no: a merge of this session the app kept after a stop is taken out again and does not count at the door. Written
  // first, so that when it cannot be written nothing of the answer is, and the person is told and asked again.
  try {
    markKeptNo(session.projectId, session.id, KEPT_OUT);
    if (no && !written) writeNo(session.projectId, no);
  } catch (error) {
    logger.error("a person's answer about held work could not be saved", { projectId: session.projectId, sessionId: session.id, decisionId: item?.id, error: serializeError(error) });
    // Without the question (the owner's answer at the door to main), the caller tells of it (answerMainDoor). When the
    // question cannot be asked again either, that error goes to the caller (answerDecision: continuing failed).
    if (!item) throw error;
    reopenQuestion(item, `integration_review:${session.id}:${tree}`);
    return { done: false, outcome: "failed", said: ANSWER_NOT_CARRIED_OUT };
  }
  // No commit to hold it for (no branch any more): the session's work is kept out until a person accepts it again.
  if (!no) {
    keepOutForPerson(session, undefined, optionId === "keep_out");
    return { done: true, outcome: "kept_out", said: `Kept out: nothing of this work is combined into ${INTEGRATION_BRANCH} before it is accepted again.` };
  }
  return carryOutNo(no, deps, waiting ? tree : undefined);
}

/**
 * The no a person's answer about held work writes (decision 0066, "One rule for every no"), for the commit its question
 * stored, else the one the app takes now (`answeredCommit`); undefined where there is none. With who answered and when.
 */
function noOfAnswer(session: Session, tree: string, optionId: "send_back" | "keep_out", deps: IntegrationDeps, item?: AttentionItem, about?: HeldAbout): HeldNo | undefined {
  const question = getAttentionItem(about?.decisionId ?? "") ?? item;
  const stored = about?.commit ?? (item?.decision?.action.type === "integration_review" ? item.decision.action.commit : undefined);
  const commit = answeredCommit(session, tree, stored);
  if (!commit) return undefined;
  const answer = question?.decision?.answer;
  return {
    sessionId: session.id,
    commit,
    choice: optionId,
    decisionId: about?.decisionId ?? item?.id ?? "",
    at: answer?.answeredAt ?? new Date().toISOString(),
    ...(answer?.answeredByUserId ? { by: answer.answeredByUserId } : {}),
    ...(stored && isCommitId(stored) && stored === commit ? { asked: true as const } : {}),
    ...(about?.undo ? { undo: about.undo } : {})
  };
}

/**
 * The noes a person's answer writes in the same transaction as the answer itself (rule 5 of "One rule for every no",
 * `answerDecision`, lib/autonomy/decisions.ts): only for a question that stored its commit, so that nothing has to be read
 * meanwhile. The answer's own carrying out writes them again, the same.
 */
export function noesOfAnswer(item: AttentionItem, optionId: string, answer: { answeredByUserId: string; answeredAt: string }): HeldNo[] {
  const action = item.decision?.action;
  const no = (sessionId: string, commit: string | undefined, choice: "send_back" | "keep_out", undo?: HeldNo["undo"]): HeldNo[] =>
    commit && isCommitId(commit) && getSessionById(sessionId)?.projectId === item.projectId ? [{ sessionId, commit, choice, decisionId: item.id, at: answer.answeredAt, by: answer.answeredByUserId, asked: true, ...(undo ? { undo } : {}) }] : [];
  if (action?.type === "integration_review" && (optionId === "send_back" || optionId === "keep_out")) return no(action.sessionId, action.commit, optionId);
  if (action?.type !== "record_only" || action.topic !== "main_door") return [];
  const one = /^undo-(0|[1-9]\d{0,3})$/.exec(optionId);
  const groups = action.groups ?? [];
  const chosen = one ? [Number(one[1])] : optionId === "revert" ? groups.map((_group, index) => index) : [];
  return chosen.flatMap((index) => (groups[index]?.held ? no(groups[index]!.held!.sessionId, groups[index]!.held!.commit, "send_back") : []));
}

/**
 * A person's no, carried out (`personNo`): the session's work must be accepted again by a person, and each refused commit
 * counts at the door till then. `keepOut`: no agent is started for it any more meanwhile.
 */
function noMark(session: Session, commit: string | undefined, keepOut = false, at = new Date().toISOString()): Pick<IntegrationState, "personNo" | "personMustAccept" | "reacceptanceRequired"> {
  const before = getSessionById(session.id)?.integrationState?.personNo;
  const commits = [...new Set([...(before?.commits ?? []), ...(commit ? [commit] : [])])];
  // The newest answer, by the time it was given, decides whether the agent may be started again (`at`: when the person
  // answered); an older answer carried out later changes neither.
  const older = Boolean(before && Date.parse(before.at) > Date.parse(at));
  const stop = older ? before!.keepOut : keepOut;
  return { ...MUST_BE_REACCEPTED, personNo: { at: older ? before!.at : at, commits, ...(stop ? { keepOut: true as const } : {}) } };
}

/**
 * "Keep it out": no agent and no cost; the work is combined only once a person accepts it again. `keepOut`: the person
 * chose "Keep it out", so no new turn of its agent is started either (a "Send it back" to work that ended keeps it out too,
 * but does not stop its agent).
 */
function keepOutForPerson(session: Session, commit: string | undefined, keepOut: boolean, at?: string): void {
  const state = getSessionById(session.id)?.integrationState;
  patchSession(session.id, { reviewRecord: undefined });
  // A session at work or ended keeps its state; finished work leaves the queue and its hold.
  const finished = getSessionById(session.id)?.status === "completed";
  setState(session, { status: finished ? "escalated" : (state?.status ?? "escalated"), ...(finished ? { message: `Kept out of ${INTEGRATION_BRANCH} by a person's decision.`, heldTree: undefined } : {}), ...noMark(session, commit, keepOut, at) });
  refreshBranchState(session.projectId);
}

/**
 * Carries out one person's no (decision 0066, "One rule for every no") and ends it once done; until then it stays open
 * and the merge and the door refuse what contains it. Where its commit is in already (in rf/integration, also inside a
 * newer commit), an undo of the step that brought it in is filed, or, where that is live, a task for an agent to take it
 * out (`undoForNo`). Otherwise what the person chose: "Keep it out" keeps the work out with no agent; "Send it back" gives
 * finished work to its agent. A merge of the session under way is left to finish: its move looks at open noes once more
 * (`integrateOne`). A session that ended or whose agent works already is marked so it is accepted again first. `tree`: the
 * result the work is held at where the answer was given for exactly it.
 */
async function carryOutNo(stored: HeldNo, deps: IntegrationDeps, tree?: string): Promise<HeldAnswer> {
  // A record of older code is a "Send it back".
  const no: HeldNo = { ...stored, choice: stored.choice ?? "send_back" };
  const projectOf = getSessionById(no.sessionId)?.projectId;
  // Only one carries it out at a time: the answer that wrote it, or a run of the integration worker.
  if (projectOf && !claimNo(projectOf, no)) return { done: false, outcome: "held_no", said: NO_KEPT_SAID(no) };
  try {
    return await carryOutClaimedNo(no, deps, tree);
  } finally {
    if (projectOf) updateNo(projectOf, no, { claimedUntil: undefined });
  }
}

async function carryOutClaimedNo(no: HeldNo, deps: IntegrationDeps, tree?: string): Promise<HeldAnswer> {
  const projectId = getSessionById(no.sessionId)?.projectId;
  const session = getSessionById(no.sessionId);
  if (!session || !projectId) return { done: false, outcome: "not_waiting", said: "The session is gone, so nothing of it can be added." };
  const end = (answer: HeldAnswer): HeldAnswer => {
    endNo(projectId, no.sessionId, no.commit);
    return answer;
  };
  // A merge of this session under way is left to finish or fail first: its move looks at open noes once more.
  const state = session.integrationState;
  if (state?.status === "merging") return { done: false, outcome: "held_no", said: NO_KEPT_SAID(no) };
  const mode = resolveGitMode(deps.mode);
  const undo = mode === "mock" ? ({ filed: false, why: "not_in" } as const) : undoForNo(projectId, no, deps.mode);
  if (undo.filed) {
    if (state?.status !== "merged" && !no.carried) keepOutForPerson(session, no.commit, no.choice === "keep_out", no.at);
    return end({ done: true, outcome: "kept_out", said: undo.said });
  }
  // What the person chose was done before; whether that version is in could not be told then, and now it can or not.
  if (no.carried) return undo.why === "not_in" ? end({ done: true, outcome: "kept_out", said: NO_KEPT_SAID(no) }) : { done: false, outcome: "held_no", said: NO_KEPT_SAID(no) };
  if (undo.why === "unknown" && state?.status === "merged") return { done: false, outcome: "held_no", said: NO_KEPT_SAID(no) };
  // Merged with other work that does not hold that version: nothing of it is in, and the merge is not touched.
  if (state?.status === "merged") return end({ done: true, outcome: "kept_out", said: `Nothing of the version you said no to is in ${INTEGRATION_BRANCH}; nothing else needed doing.` });
  // Whether that version is in already cannot be told yet (git or main on GitHub unreadable): what the person chose is
  // carried out now, and the no stays open until the app can tell, to file an undo where it is in.
  const finish = (answer: HeldAnswer): HeldAnswer => {
    if (undo.why === "not_in") return end(answer);
    updateNo(projectId, no, { carried: true });
    return { ...answer, said: `${answer.said} ${NOT_TOLD_YET}` };
  };
  // "Send it back" to work that contains work a person said no to (decision 0066): no agent works on it again; it is kept
  // out, with no cost, and its task is filed anew, to be done again without that part (`redoWithout`).
  const carried = state?.mustAskHeld?.effects.find(carriesRefused);
  if (no.choice === "send_back" && session.status === "completed" && carried && state?.mustAskHeld?.commit === no.commit) {
    keepOutForPerson(session, no.commit, true, no.at);
    const refused = refusedCarried(carried);
    const taskId = refused ? redoWithout(projectId, session.id, refused) : undefined;
    return finish({ done: true, outcome: "kept_out", said: taskId ? REDO_SAID.filed : REDO_SAID.none });
  }
  if (no.choice === "send_back" && session.status === "completed") {
    setState(session, { status: state?.status ?? "awaiting_review", ...noMark(session, no.commit, false, no.at) });
    const sent = await sendBack(session, state?.reviewRequests ?? [], deps);
    // Not given to the agent, the work stays kept out until a person accepts it again (`handBack` told the person once).
    return finish(sent.done ? { ...sent, said: tree ? sent.said : SENT_BACK_OTHER(no) } : { done: true, outcome: "kept_out", said: "Kept out: the work could not be given to its agent, so it waits until a person accepts it again." });
  }
  keepOutForPerson(session, no.commit, no.choice === "keep_out", no.at);
  // "Keep it out" while the agent still works (rule 4): its present turn ends by itself, nothing of it is added, and no new
  // turn is started (`personNo.keepOut`, `startAgentInBackground`).
  if (no.choice === "keep_out" && session.status === "executing") return finish({ done: true, outcome: "kept_out", said: KEPT_OUT_AT_WORK });
  return finish({ done: true, outcome: no.choice === "send_back" && session.status === "executing" ? "sent_back" : "kept_out", said: no.choice === "send_back" ? (session.status === "executing" ? "Its agent is at work on it already. What it hands back is added only once a person accepts it." : `Kept out: the session ended, so nothing of it is combined into ${INTEGRATION_BRANCH} before it is accepted again.`) : tree ? `Kept out: nothing was combined into ${INTEGRATION_BRANCH}.` : KEPT_OUT_OTHER(no) });
}

/** What finished work in the queue says while a refused change waits to be taken out (`refusedUndoWaits`). */
export const WAITS_FOR_REFUSED_OUT = "Waits while a refused change is taken out of the shared version of the project. Nothing of this work is lost; it waits until the change is out or the question about it is answered.";

/** Said where the app could not tell whether a merge holds work a person said no to (L-c of the review of dca3858e). */
export const COULD_NOT_CHECK_NOES = "The app could not check whether this work holds work a person said no to. Nothing of it was added; the app tries again by itself.";

/** Said where a no came in while the merge looked (the review of fddc1633): the app could check, but a new no needs another look. */
export const NO_CAME_MEANWHILE = "A no about some work came in while this was being combined. Nothing of it was added; the app looks again and tries again by itself.";

/**
 * Work whose merge the app did not make because it could not tell whether it holds work a person said no to, or a no came
 * while it looked (`fresh`): queued with that said, and tried again; only a failure to tell counts towards the notice and
 * the longer waits of `countUnchecked`.
 */
function couldNotCheckNoes(session: Session, context: Record<string, unknown>, fresh = false): IntegrationOutcome {
  const previous = getSessionById(session.id)?.integrationState?.unchecked;
  const said = fresh ? NO_CAME_MEANWHILE : COULD_NOT_CHECK_NOES;
  setState(session, { status: "queued", message: said, ...(fresh ? {} : { unchecked: countUnchecked(session, previous, true) }) });
  logger.warn(fresh ? "integration did not combine the work: a no came in while it looked" : "integration did not combine the work: whether it holds work a person said no to could not be told", context);
  return { sessionId: session.id, result: "failed", detail: said };
}

/** The open noes and refused commits of the project, as keys, to tell one written since a look. */
const noKeys = (projectId: string) => [...readHeldNoes(projectId), ...readRefused(projectId)].map(({ sessionId, commit }) => `${sessionId}\0${commit}`);

/** What a person reads where a newer answer about the same work stands (decision 0066: the newest answer wins). */
const NEWER_NO_SAID = "A newer answer about this work was given, and it stands; this one is not carried out over it.";

/** What a person reads of "Keep it out" while the agent is still at work (rule 4 of "One rule for every no"). */
export const KEPT_OUT_AT_WORK = "The agent finishes what it is doing now; nothing of it is added.";
/** Which version a no holds for (rule 6): the one asked about only where the question stored it. */
const HOLDS_FOR = (no: HeldNo) => (no.asked ? "Your no holds for the version you were asked about" : "Your no holds for the work as it is now");
const SENT_BACK_OTHER = (no: HeldNo) => `The work had changed since this question. ${HOLDS_FOR(no)}: that version is not added, and the work went back to its agent.`;
const KEPT_OUT_OTHER = (no: HeldNo) => `The work had changed since this question. ${HOLDS_FOR(no)}: the work is kept out, with no agent, until a person accepts it again.`;
const NOT_TOLD_YET = "The app could not yet tell whether that version is in already; it checks again by itself and takes it out again where it is.";
const NO_KEPT_SAID = (no: HeldNo) => `${no.asked ? "Your no is saved for the version you were asked about" : "Your no is saved for the work as it is now"}: nothing that contains it is added, and the app ${no.choice === "keep_out" ? "keeps the work out" : "gives the work back to its agent"} as soon as it can.`;

/**
 * Carries out the open noes (lib/must-ask/held-noes.ts), inside the integration worker before anything is combined. One
 * that cannot be carried out yet stays open; the person is told so once, not on every run.
 */
async function carryOutPersonNoes(projectId: string, deps: IntegrationDeps): Promise<void> {
  for (const no of readHeldNoes(projectId)) {
    try {
      const done = await carryOutNo(no, deps);
      if (done.done) {
        logger.info("a person's no was carried out", { projectId, sessionId: no.sessionId, outcome: done.outcome });
        continue;
      }
    } catch (error) {
      logger.error("a person's no could not be carried out yet", { projectId, sessionId: no.sessionId, error: serializeError(error) });
    }
    // Not where it ended meanwhile, or another answer or run carries it out now.
    const open = readHeldNoes(projectId).find((entry) => entry.sessionId === no.sessionId && entry.commit === no.commit);
    if (no.noticed || !open || (open.claimedUntil && Date.parse(open.claimedUntil) > Date.now())) continue;
    createAttentionItem({
      projectId,
      severity: "warning",
      key: `person-no/${no.sessionId}/${no.commit}`,
      title: "The app could not yet do what you said no to",
      detail: `Your no is saved and in force: nothing that contains that work is added or goes live. ${no.carried ? "The app could not yet tell whether that work had been added already" : `The app could not ${no.choice === "keep_out" ? "keep the work out" : "give the work back to its agent"} yet`}, and tries again by itself. There is nothing for you to do.`,
      link: `/projects/${projectId}/sessions/${no.sessionId}`
    });
    updateNo(projectId, no, { noticed: true });
  }
}

/** Sends held work back to its agent for a person: it is accepted again by a person before it is combined. */
async function sendBack(session: Session, concerns: readonly string[], deps: IntegrationDeps): Promise<HeldAnswer> {
  setState(session, { status: "awaiting_review", ...MUST_BE_REACCEPTED });
  const detail = ["A person sent this work back after the review of the merged result:", ...concerns.map((concern) => `- ${concern}`)].join("\n");
  const path = integrationWorktreePath(getSystemSettings().sourceCodeRoot, session.projectId);
  const outcome = await handBack(session, "changes_requested", detail, deps, path, concerns[0], [...concerns]);
  return outcome.result === "changes_requested" ? { done: true, outcome: "sent_back", said: "Sent back to the agent." } : { done: false, outcome: "failed", said: "The work could not be sent back; see the project's attention list." };
}

/** Message sent into the session's own conversation. */

const STILL: Record<HandBackKind, string> = { conflict: "conflicts", checks_failed: "fails the checks", changes_requested: "does not pass the review" };
const SENT_BACK: Record<HandBackKind, string> = {
  conflict: "Its branch conflicts with the integration branch.",
  checks_failed: "Checks failed after combining it with the others.",
  changes_requested: "The review of the merged result asks for changes."
};

async function handBack(
  session: Session,
  kind: HandBackKind,
  detail: string,
  deps: IntegrationDeps,
  /** The integration worktree: it sees the same refs as the session's. */
  cwd: string,
  /** What is stored on the session when the first line of `detail` is not enough. */
  summary?: string,
  /** What the review of the merge asked for; later reviews are shown it. */
  reviewRequests?: string[]
): Promise<IntegrationOutcome> {
  const projectId = session.projectId;
  // What was approved before says nothing about what comes back.
  patchSession(session.id, { reviewRecord: undefined });
  if (reviewRequests) {
    setState(session, { status: getSessionById(session.id)!.integrationState!.status, reviewRequests, heldTree: undefined });
  }
  const attempts = (getSessionById(session.id)?.integrationState?.attempts ?? 0) + 1;
  const link = `/projects/${projectId}/sessions/${session.id}`;
  // A person reads every request; the agent gets the first ones of each owner (`detail`).
  const forPerson = reviewRequests ? reviewRequests.map((request) => `- ${request}`).join("\n") : detail;
  // Requested changes the agent never got must not be settled by asking the owners again on a retry.
  const notReached = kind === "changes_requested" ? MUST_BE_REACCEPTED : {};
  if (attempts > MAX_INTEGRATION_RETRIES) {
    setState(session, { status: "escalated", attempts, message: summary ?? detail, ...NO_HANDBACK_INFO, ...notReached });
    refreshBranchState(projectId, { status: "attention", note: `${session.id} could not be combined after ${MAX_INTEGRATION_RETRIES} tries.` });
    createAttentionItem({
      projectId,
      severity: "warning",
      title: `Work from ${session.id} cannot be combined with the rest`,
      detail: `The agent was asked ${MAX_INTEGRATION_RETRIES} times to update its branch onto ${INTEGRATION_BRANCH} and it still ${STILL[kind]}.\n\n${forPerson}`,
      recommendation: "Open the session and look at the branch, or tell the agent how the two changes should fit together.",
      link
    });
    recordAutopilotEvent({
      projectId,
      ruleId: "escalation",
      kind: "blocked",
      summary: `Stopped trying to integrate ${session.id}`,
      outcome: `${MAX_INTEGRATION_RETRIES} hand-backs did not fix it.`,
      refs: { sessionId: session.id }
    });
    return { sessionId: session.id, result: "escalated", detail };
  }

  // A retry a person asked for stays within the spend budget: over it, no agent is started.
  const spend = getSessionById(session.id)?.integrationState?.retried ? checkRetrySpend(loadPolicy(projectId).rules, projectId, session.id) : undefined;
  if (spend?.outcome === "ask") {
    const reason = `The agent was not asked to update the branch. ${spend.reason}`;
    setState(session, { status: "escalated", message: reason, ...NO_HANDBACK_INFO, ...notReached });
    refreshBranchState(projectId, { status: "attention", note: `${session.id} was not sent back: it would go over your Claude budget.` });
    createAttentionItem({
      projectId,
      severity: "warning",
      title: `Work from ${session.id} needs an update but would go over your Claude budget`,
      detail: `${reason}\n\n${forPerson}`,
      recommendation: "Retry the integration from the session page once the budget allows it.",
      link
    });
    return { sessionId: session.id, result: "escalated", detail: reason };
  }

  const stored = (summary ?? detail.split("\n")[0]).slice(0, 300);
  setState(session, { status: kind, attempts, message: stored, ...NO_HANDBACK_INFO });
  refreshBranchState(projectId);
  recordAutopilotEvent({
    projectId,
    ruleId: "session_acceptance",
    kind: "automatic",
    summary: `Sent ${session.id} back to update onto ${INTEGRATION_BRANCH}`,
    outcome: SENT_BACK[kind],
    refs: { sessionId: session.id }
  });
  try {
    // The session is "completed"; the agent works again, in its own worktree (recreated from its branch if it was removed).
    transitionSessionStatus(session.id, "executing");
    // Read just before sending: rf/integration may have moved since the merge that failed.
    const info = refreshHandBack(getSessionById(session.id)!, { kind, cwd, mode: resolveGitMode(deps.mode) });
    const started = await (deps.startAgent ?? startAgentInBackground)({ sessionId: session.id, message: buildHandBackMessage(kind, detail, info) });
    if (!started.ok) {
      logger.warn("could not resume a session to fix an integration problem", { projectId, sessionId: session.id, reason: started.reason });
      transitionSessionStatus(session.id, "completed");
      setState(session, { status: "escalated", attempts, message: started.reason, ...notReached });
      refreshBranchState(projectId, { status: "attention", note: `${session.id} could not be resumed: ${started.reason}` });
      createAttentionItem({
        projectId,
        severity: "warning",
        title: `Work from ${session.id} needs an update but the agent could not be resumed`,
        detail: `${forPerson}\n\nThe agent could not be started: ${started.reason}`,
        link
      });
      return { sessionId: session.id, result: "escalated", detail: started.reason };
    }
  } catch (error) {
    logger.error("hand-back failed", { projectId, sessionId: session.id, error: serializeError(error) });
    return { sessionId: session.id, result: "failed", detail: "hand-back threw" };
  }
  return { sessionId: session.id, result: kind, detail };
}

/**
 * Why rf/integration may not be pushed: the branch or its worktree is not where the last merge that passed the checks
 * left them, or that cannot be read. `undefined` when both are.
 */
function notWhereChecked(projectId: string, path: string, passed: string | undefined, mode: GitRuntimeMode): string | undefined {
  if (mode === "mock") {
    return undefined;
  }
  const { sharedRepoPath } = projectCheckoutPaths(getSystemSettings().sourceCodeRoot, projectId);
  const git = (cwd: string, args: string[]) => runGit({ projectId, cwd, args: [...TRUE_HISTORY_CONFIG, ...args], mode });
  const ref = `refs/heads/${INTEGRATION_BRANCH}`;
  try {
    if (!isCommitId(passed)) {
      return "the app has no record of the commit that passed the checks";
    }
    if (!existsSync(join(path, ".git")) || !isOwnWorktree((args) => git(path, args), path, sharedRepoPath)) {
      return "the integration worktree is missing or is not a worktree of the shared checkout";
    }
    const head = git(path, ["symbolic-ref", "--quiet", "HEAD"]);
    if (!head.ok || head.value.stdout.trim() !== ref) {
      return `the integration worktree is not on ${INTEGRATION_BRANCH}`;
    }
    // 1: it is not a symbolic ref. Anything else could not be read.
    const symbolic = git(sharedRepoPath, ["symbolic-ref", "--quiet", ref]);
    if (symbolic.ok || symbolic.completed?.status !== 1) {
      return `${INTEGRATION_BRANCH} is a symbolic ref, or could not be read`;
    }
    const tip = git(sharedRepoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return tip.ok && tip.value.stdout.trim() === passed ? undefined : `${INTEGRATION_BRANCH} is not at ${passed.slice(0, 8)}, the commit that passed the checks`;
  } catch (error) {
    logger.error("could not check the integration branch before the push", { projectId, error: serializeError(error) });
    return `${INTEGRATION_BRANCH} could not be checked`;
  }
}

function refusePush(projectId: string, reason: string): void {
  const note = `${INTEGRATION_BRANCH} was not pushed: ${reason}.`;
  refreshBranchState(projectId, { status: "attention", note });
  logger.warn("integration branch not pushed", { projectId, reason });
  createAttentionItem({
    projectId,
    severity: "warning",
    title: `${INTEGRATION_BRANCH} was not pushed: it is not where the checks left it`,
    detail: `${note} Something else changed the branch or its worktree after the checks.`,
    recommendation: "For the operator: compare the branch in the project's shared checkout with the merges the app recorded before anything is merged from it. There is nothing for you to do.",
    link: `/projects/${projectId}`
  });
}

/** After the queue is empty: record the state, publish the integration branch for review and surface that it is ready. */
async function finishRun(projectId: string, parent: NonNullable<ReturnType<typeof getParentRepositoryByProjectId>>, deps: IntegrationDeps, options: { evenWhileQueued?: boolean } = {}): Promise<void> {
  const state = getProjectIntegrationState(projectId);
  if ((queuedSessions(projectId).length && !options.evenWhileQueued) || !state.mergedSessionIds.length) {
    refreshBranchState(projectId);
    return;
  }
  if (state.status === "attention") {
    return;
  }
  const mode = resolveGitMode(deps.mode);
  const path = integrationWorktreePath(getSystemSettings().sourceCodeRoot, projectId);
  const elsewhere = notWhereChecked(projectId, path, state.head, mode);
  if (elsewhere) {
    refusePush(projectId, elsewhere);
    return;
  }
  let pushNote: string;
  const actor = autopilotActorUserId(projectId);
  const authorization = actor ? getGithubAuthorization(actor, parent.githubOrg) : undefined;
  if (authorization) {
    const result = (deps.push ?? pushSessionBranch)({
      projectId,
      parentRepositoryPath: path,
      githubOrg: parent.githubOrg,
      githubRepoName: parent.githubRepoName,
      defaultBranch: parent.defaultBranch,
      fallbackBranch: INTEGRATION_BRANCH,
      // By name and commit, never whatever HEAD is: the branch can change after the check above.
      branch: INTEGRATION_BRANCH,
      expectedCommit: state.head,
      accessToken: authorization.accessToken,
      mode
    });
    if (!result.ok && result.errorDescription === PUSH_BRANCH_MOVED) {
      refusePush(projectId, `${INTEGRATION_BRANCH} changed while it was being pushed`);
      return;
    }
    pushNote = !result.ok
      ? ` It could not be pushed for review: ${result.errorDescription}`
      : result.value.pushed
        ? ` Pushed to ${INTEGRATION_BRANCH} on GitHub for review.`
        : "";
    const held = result.ok ? result.value.held : undefined;
    if (held) {
      const count = held.names.length + held.omitted;
      pushNote += ` ${count} file${count === 1 ? "" : "s"} under .github or CODEOWNERS ${count === 1 ? "was" : "were"} held back: the operator applies ${count === 1 ? "it" : "them"} to ${parent.defaultBranch}.`;
      raiseHeldFilesDecision({
        projectId,
        held,
        branch: INTEGRATION_BRANCH,
        pushed: result.ok && result.value.pushed,
        defaultBranch: parent.defaultBranch,
        link: `/projects/${projectId}`
      });
    }
  } else {
    pushNote = " It was not pushed: no GitHub connection for the project's organisation.";
  }

  const rules = loadPolicy(projectId).rules;
  const mergePolicy = rules.mergeToDefaultBranch;
  const sessions = state.mergedSessionIds.join(", ");
  emitWorkflowSignal({ kind: "integration_ready", projectId, head: state.head });
  refreshBranchState(projectId, { status: "ready", note: `${state.mergedSessionIds.length} session${state.mergedSessionIds.length === 1 ? "" : "s"} merged; all checks passed.${pushNote}` });
  createAttentionItem({
    projectId,
    severity: "info",
    title: `${INTEGRATION_BRANCH} is ready to merge into ${parent.defaultBranch}`,
    detail: `Accepted work from ${sessions} is combined in ${INTEGRATION_BRANCH}; every merge passed the checks the project has (type check, tests, lint).${pushNote}`,
    recommendation:
      mergePolicy === "ask"
        ? `Your policy asks before anything goes to ${parent.defaultBranch}: review the branch and merge it when you are ready. The app does not merge it.`
        : `Your rule allows it: the app puts this work on the main branch (${parent.defaultBranch}) by itself within about an hour, once its tests on GitHub passed and nothing in it waits for your answer.`,
    link: `/projects/${projectId}`
  });
  recordAutopilotEvent({
    projectId,
    ruleId: "merge_to_default_branch",
    kind: "recorded",
    summary: `${INTEGRATION_BRANCH} is ready (${sessions})`,
    outcome: mergePolicy === "ask" ? `Policy is "ask": left for a person to merge into ${parent.defaultBranch}.` : `The rule is "${mergePolicy}": the app puts it on the main branch by itself once its tests on GitHub passed and nothing in it waits for your answer.`
  });
}

/** The session a saved answer about held work was not carried out for (continuing failed), while it still waits for that very answer. */
function unfinishedReview(item: AttentionItem): Session | undefined {
  const action = item.decision?.action;
  if (action?.type !== "integration_review" || item.status !== "answered" || item.decision?.answer?.outcome !== CONTINUE_FAILED_OUTCOME) return undefined;
  const session = getSessionById(action.sessionId);
  const state = session?.integrationState;
  return session?.projectId === item.projectId && session.status === "completed" && state?.status === "awaiting_review" && state.heldTree === action.tree ? session : undefined;
}

/**
 * Whether a person's answer about held work was saved and nothing of it carried out (continuing failed, answerDecision)
 * while the work still waits for that very answer: then the autopilot scan asks the question again
 * (`settleUnfinishedReviews`). Not where the no is in force already (`reacceptanceRequired`, a send-back whose hand-back
 * to the agent failed): asked again, no answer could combine the work.
 */
export function reviewWaitsAgain(item: AttentionItem): boolean {
  const session = unfinishedReview(item);
  return Boolean(session && !session.integrationState?.reacceptanceRequired);
}

/**
 * Asks again each question about held work whose latest answer `reviewWaitsAgain`; the new question is the latest after
 * that. A send-back whose no is in force but whose hand-back to the agent failed is not asked again: the work stays kept
 * out, and one notice says so (raised once, also after a person closed it).
 */
function settleUnfinishedReviews(projectId: string): void {
  for (const session of listSessionsForProject(projectId)) {
    const tree = session.integrationState?.heldTree;
    if (!tree) continue;
    const base = `integration_review:${session.id}:${tree}`;
    const { latest } = latestQuestion(projectId, base);
    if (!latest) continue;
    if (reviewWaitsAgain(latest)) {
      reopenQuestion(latest, base);
      continue;
    }
    if (!unfinishedReview(latest)?.integrationState?.reacceptanceRequired) continue;
    // The notice names a send-back only where the answer was one; another answer found an earlier keep-out in force.
    const sentBack = latest.decision?.answer?.optionId === "send_back";
    const title = sentBack ? `The work of ${session.id} stays kept out: it could not be sent back` : `The work of ${session.id} stays kept out: an answer about it could not be carried out`;
    if (listAttentionItems({ projectIds: [projectId] }).some((item) => item.title === title)) continue;
    createAttentionItem({
      projectId,
      severity: "warning",
      title,
      detail: sentBack
        ? `A person's answer to send it back was saved and is in force: the work is not combined into ${INTEGRATION_BRANCH} before it is accepted again. The app could not hand it back to the agent, so nothing is changing it.`
        : `A person's answer about it was saved, but the app could not carry it out. An earlier decision to keep it out is still in force: the work is not combined into ${INTEGRATION_BRANCH} before it is accepted again, and nothing is lost.`,
      recommendation: sentBack ? "Ask the operator to send it back to the agent." : "Accept the work again on its page when it is ready, or ask the operator to look at it.",
      link: `/projects/${projectId}/sessions/${session.id}`
    });
  }
}

/** Autopilot scan: picks up queued work after a restart (a run interrupted mid-merge is simply started again). */
export function resumeIntegrations(): string[] {
  const resumed: string[] = [];
  for (const project of listAllProjects()) {
    try {
      settleUnfinishedReviews(project.id);
    } catch (error) {
      logger.error("could not ask again about held work whose answer was not carried out", { projectId: project.id, error: serializeError(error) });
    }
    retryUnreviewedHolds(project.id);
    retryUncheckedHolds(project.id);
    requeueOldHolds(project.id);
    requeueHoldsWithoutCommit(project.id);
    releaseWaiting(project.id, undefined, new Set());
    if (integrationDue(project.id) && scheduleIntegration(project.id)) {
      resumed.push(project.id);
    }
  }
  return resumed;
}

/**
 * Whether the integration worker has something to do: queued work, an undo or an answer to carry out, a person's no, or
 * a move of rf/integration the app made and did not finish recording before it stopped, which the next run records and
 * pushes also when nothing else is queued.
 */
export function integrationDue(projectId: string): boolean {
  return Boolean(
    dueSessions(projectId).length ||
      hasRequestedReverts(projectId) ||
      hasUnfinishedAnswers(projectId) ||
      readHeldNoes(projectId).length > 0 ||
      readMetadataValue(integrationIntentKey(projectId))
  );
}
