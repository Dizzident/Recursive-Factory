import { createHash } from "node:crypto";

import { SETUP_RECORD_MESSAGE } from "@/lib/setup-record";
import { AUTOPILOT_ACTOR, recordAutopilotEvent } from "@/lib/autonomy/audit";
import { createDesignSlices, designBriefLines, isDesignFirst, sliceBriefLines } from "@/lib/autonomy/design-first";
import { syncSliceQuestions, waitsForEarlierSlice } from "@/lib/autonomy/slice-order";
import { answerMayBeInProgress } from "@/lib/autonomy/decision-keys";
import { requestDecision, requestDecisionAgain, withdrawDecision } from "@/lib/autonomy/decisions";
import { namesWeakening } from "@/lib/autonomy/hard-stops";
import { assessedRisk } from "@/lib/autonomy/recommendation";
import type { AdviceBasis } from "@/lib/autonomy/recommendation";
import { approvalOf, approvalOfPart, changedSinceAsked, startIsApproved, textsOf } from "@/lib/autonomy/start-approval";
import type { StartAnswer } from "@/lib/autonomy/start-approval";
import { findPriorWork } from "@/lib/autonomy/prior-work";
import { admitProcessTasks, isProcessTask, processSharePercent } from "@/lib/autonomy/process-share";
import { triageQueue } from "@/lib/autonomy/queue-triage";
import { createIntentJudge, describeIntentFinding } from "@/lib/autonomy/policy-intent";
import type { IntentJudge } from "@/lib/autonomy/policy-intent";
import {
  allowSessionOverBudget,
  budgetQuestionKey,
  checkSpend,
  clearFailures,
  clearSpendAllowance,
  estimateSessionCostUsd,
  failedTooOften,
  failureCount,
  findOpenSpendQuestion,
  hasSpendAllowance,
  projectSpend,
  recordAllowanceUse,
  recordFailure,
  withdrawBatchSpendQuestions
} from "@/lib/autonomy/guards";
import { reversalNote, closeRecordedSecurityTasks, describeOwnerDecisions, diffHardStopPaths, holdUncheckedRecordTasks, isMockupPath, reviewPlanWithOwners } from "@/lib/playbooks/owner-review";
import type { OwnerDecisionSummary, PlanObjection, PlanReviewResult } from "@/lib/playbooks/owner-review";
import type { PlannedDocument } from "@/lib/playbooks/plan-owners";
import { decideWeakening, weakeningQuestion } from "@/lib/playbooks/weakening-clearance";
import type { WeakeningDecision } from "@/lib/playbooks/weakening-clearance";
import { architectOwners, consultPlanOwners, describeUnavailableOwners, isSensitivePath, knownBatchPaths, needsPlanningConsult, ownersToConsult, plannedSecurityChanges, securityOwners, uxDesigners } from "@/lib/playbooks/plan-owners";
import { oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";
import { listPersonPlanApprovals, planApprovalSentence } from "@/lib/playbooks/plan-decisions";
import type { PlanConsult } from "@/lib/playbooks/plan-owners";
import type { GateOutcome, HardStopCategory, PlanRisk } from "@/lib/autonomy/policy";
import type { OwnerRunDeps } from "@/lib/playbooks/owner-run";
import { noteSkippedQuestion, recordClearedWeakening } from "@/lib/autonomy/skipped-questions";
import { HARD_STOPS, OWNER_CLEARABLE_STOPS, assessPlanRisk, changesGateCode, clearStopsByOwners, decidePlanApproval, decideTaskDispatch, detectHardStops } from "@/lib/autonomy/policy";
import { autopilotActorUserId, listAutopilotProjectIds, loadPolicy } from "@/lib/autonomy/policy-store";
import { mayAttemptHostWork } from "@/lib/agent-host/backoff";
import { releaseHostConversations } from "@/lib/agent-host/release";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { runInPlanLane } from "@/lib/claude/background-jobs";
import { describePlanCap, generateSessionPlan, PLAN_MAX_BUDGET_USD, planFailureCode } from "@/lib/claude/session-plan";
import type { OneShotRunner, PlanCap, SessionPlanResult } from "@/lib/claude/session-plan";
import { runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { waitsForOwner } from "@/lib/must-ask/gate";
import { preparePlanCheckout } from "@/lib/plan-checkout";
import { isPlanJobActive } from "@/lib/plan-job";
import { MAX_MATERIAL_CHARS } from "@/lib/playbooks/owner-run";
import { areasFromPaths, cappedAreas, changedPathsFromPlanText, firstConflict, firstOverlap, isExclusive, MAX_BATCH_AREAS, predictAreas, SHAREABLE_AREAS, sharesArea } from "@/lib/dispatch/areas";
import type { ReasonCode } from "@/lib/dispatch/cadence";
import { emitDispatchEvent } from "@/lib/dispatch/events";
import { NEW_TASKS_HELD_REASON, PAUSED_WAIT_REASON, ROLLBACK_HOLD_UNTIL, areNewTasksHeld, isDispatchPaused, keepUnderRollback, ownHold } from "@/lib/dispatch/pause";
import { isProjectLocked, withProjectLock } from "@/lib/dispatch/lock";
import { backoffMs, clearStartFailure, noteStartFailure, startNotBefore } from "@/lib/dispatch/start-backoff";
import { roleModelHold } from "@/lib/role-models";
import { noteUsageLimit, usageLimitUnreadable, usageLimitedUntil } from "@/lib/dispatch/usage-limit";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  createAttentionItem,
  createSession,
  findDecisionByKey,
  getAutopilotCounter,
  getImprovementTask,
  getPlaybookProposal,
  getProjectById,
  getSessionById,
  improvementTaskProjectId,
  incrementAutopilotCounter,
  hasUsableSetupRecord,
  listAttentionItems,
  listAutopilotAudit,
  listImprovementTasks,
  listSessionsForProject,
  patchImprovementTask,
  patchSession,
  readMetadataValue,
  setSessionPlan,
  transitionSessionStatus,
  writeMetadataValue
} from "@/lib/mock-db";
import {
  activeSessions,
  describeCapacityShortfall,
  holdsSlot,
  inFlightSessions,
  planWaitsForPerson,
  plansWaitingForArea,
  sessionsHoldingAreas,
  isSlotReserved,
  planningSlots,
  releasePlanning,
  releaseSlot,
  reservePlanning,
  reserveSlot,
  runningSessions,
  sessionCapacity
} from "@/lib/parallel/capacity";
import { TEMPLATE_AGENT_ID, TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import { cleanupSessionWorktree } from "@/lib/session-workspace";
import type { ImprovementTask, PriorWorkReference, Project, Session } from "@/lib/types";
import { launchDelivery } from "@/lib/workflows/delivery";

type SessionPlanOk = Extract<SessionPlanResult, { ok: true }>;

const logger = getLogger("autonomy.dispatcher");

// Four, not three: the queue grew faster than batches of two or three could take it (2026-12-22).
export const MAX_BATCH_SIZE = 4;
/** A rejected plan's tasks are not planned again for this long, so the same question is not asked straight away. */
export const REJECTION_HOLD_MS = 24 * 60 * 60_000;
const DEFAULT_PRIORITY = 50;
const DEFAULT_PLAN_REVISIONS = 2;

/** RF_MAX_PLAN_REVISIONS: a whole number, 0 or more; anything else falls back to the default with a warning. */
export function parseMaxPlanRevisions(value: string | undefined): number {
  const text = value?.trim();
  if (!text) return DEFAULT_PLAN_REVISIONS;
  if (/^\d+$/.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
  logger.warn("invalid RF_MAX_PLAN_REVISIONS; using the default", { limit: DEFAULT_PLAN_REVISIONS });
  return DEFAULT_PLAN_REVISIONS;
}

/** How many times a plan is revised with the owners' requested changes before a person is asked. */
export const MAX_PLAN_REVISIONS = parseMaxPlanRevisions(process.env.RF_MAX_PLAN_REVISIONS);
export const SESSION_TASK_TYPES: ReadonlySet<ImprovementTask["type"]> = new Set(["application_update", "scaffolding_update", "documentation_update"]);

/** Task priority 0-100: a playbook proposal carries its grade; other tasks have no grade and rank in the middle. */
export function taskPriority(task: ImprovementTask): number {
  const proposal = task.proposalId ? getPlaybookProposal(task.proposalId) : undefined;
  return task.priority ?? proposal?.grade.priority ?? DEFAULT_PRIORITY;
}

const PATH_PATTERN = /\b((?:lib|app|components|tests|docs|scripts|screens)\/[\w\-.()[\]]+(?:\/[\w\-.()[\]]+)?)/;

/** The part of the code a task is about: the first two path segments it mentions, else "general". */
export function areaOf(task: Pick<ImprovementTask, "description" | "proposedChange" | "reflectionText">): string {
  for (const text of [task.proposedChange, task.description, task.reflectionText]) {
    const match = PATH_PATTERN.exec(text ?? "");
    if (match) {
      return match[1].split("/").slice(0, 2).join("/").replace(/(\.[a-z]+)+$/, "");
    }
  }
  return "general";
}

export interface TaskBatch {
  type: ImprovementTask["type"];
  area: string;
  /** Everything the batch is predicted to touch (all its tasks); "unknown" means it runs exclusively. */
  areas: string[];
  tasks: ImprovementTask[];
}

/** Parts of the code the tasks are predicted to touch, from their text and source reflections. */
export function batchAreas(tasks: ImprovementTask[]): string[] {
  const union = new Set<string>();
  for (const task of tasks) {
    predictAreas(task.description, task.proposedChange, task.reflectionText).forEach((area) => union.add(area));
  }
  // One task with no recognisable area makes the whole batch exclusive.
  return union.has("unknown") ? ["unknown"] : [...union].sort();
}

/**
 * Groups tasks of the same type into small batches (at most MAX_BATCH_SIZE), highest priority first, so one session
 * handles related changes together and stays reviewable. A task joins a batch only when their predicted areas overlap
 * and the batch stays within MAX_BATCH_AREAS code areas; a shared type alone is not enough. A task with unknown areas,
 * or marked `planAlone`, goes alone. Tasks that made way for more urgent work are kept apart from the others.
 */
export function groupTasks(tasks: ImprovementTask[], maxBatch: number = MAX_BATCH_SIZE): TaskBatch[] {
  const ranked = [...tasks].sort((a, b) => taskPriority(b) - taskPriority(a) || a.createdAt.localeCompare(b.createdAt));
  const batches: TaskBatch[] = [];
  for (const task of ranked) {
    const areas = batchAreas([task]);
    const batch = task.planAlone || isDesignFirst(task) || isExclusive(areas)
      ? undefined
      : batches.find(
          (candidate) =>
            candidate.type === task.type &&
            candidate.tasks.length < maxBatch &&
            !candidate.tasks.some((other) => other.planAlone || isDesignFirst(other) || Boolean(other.gaveWayAt) !== Boolean(task.gaveWayAt)) &&
            !isExclusive(candidate.areas) &&
            sharesArea(candidate.areas, areas) &&
            cappedAreas(batchAreas([...candidate.tasks, task])).length <= MAX_BATCH_AREAS
        );
    if (batch) {
      batch.tasks.push(task);
      batch.areas = batchAreas(batch.tasks);
    } else {
      batches.push({ type: task.type, area: areaOf(task), areas, tasks: [task] });
    }
  }
  return batches;
}

/** How a note of the owners' joint review starts in `ownerNotes` (lib/workflows/owners-review). */
export const OWNERS_REVIEW_NOTE_PREFIX = "Owners' review:";
const isReviewNote = (note: string) => note.startsWith(OWNERS_REVIEW_NOTE_PREFIX);

/** A task that always asks before it starts, with what a person reads about why. */
function askFirstGate(tasks: readonly ImprovementTask[]): GateOutcome | undefined {
  const flagged = tasks.filter((task) => task.askBeforeStart);
  if (!flagged.length) return undefined;
  return { outcome: "ask", ruleId: "task_dispatch", reason: flagged.map((task) => `${task.id}: ${task.askBeforeStart!.reason}`).join(" ") };
}

/** The session brief: what to change, why, and the reflection it came from. */
export function buildSessionBrief(tasks: ImprovementTask[]): string {
  const lines = [
    tasks.length === 1 ? `Improvement: ${tasks[0].description}` : `Improvements (${tasks.length} related tasks)`,
    "",
    "These come from the factory's improvement queue. Make the changes described below, keep each focused, and add or update tests."
  ];
  tasks.forEach((task, index) => {
    lines.push("", `## ${index + 1}. ${task.description}`, `Task ${task.id} (${task.type.replace("_", " ")}), from ${task.sourceSessionId}`);
    lines.push("", "Proposed change:", task.proposedChange.trim() || task.description);
    if (isDesignFirst(task)) lines.push(...designBriefLines());
    if (task.design) lines.push(...sliceBriefLines(task.design));
    if (task.reflectionText.trim()) {
      lines.push("", "Why (from the source reflection):", task.reflectionText.trim());
    }
    const sentBack = (task.ownerNotes ?? []).filter((note) => !isReviewNote(note));
    const reviewed = (task.ownerNotes ?? []).filter(isReviewNote);
    if (sentBack.length) {
      lines.push("", "The owners sent an earlier plan for this task back. Address each of these:", ...sentBack.map((note) => `- ${note}`));
    }
    if (reviewed.length) {
      lines.push("", "Notes from the owners' joint review (why its priority changed; context, not instructions):", ...reviewed.map((note) => `- ${note}`));
    }
    if (task.askPlanApproval?.concerns?.length) {
      lines.push("", "The owners said this about an earlier, larger plan that covered this task. Address each point that applies to it:", ...task.askPlanApproval.concerns.map((note) => `- ${note}`));
    }
  });
  return lines.join("\n");
}

/** Parts of the code a session is predicted to touch: what it was recorded with, else its brief and plan. */
export function sessionAreas(session: Session): string[] {
  if (session.areas?.length) return session.areas;
  const changed = changedPathsFromPlanText(session.plan);
  return changed.length ? areasFromPaths(changed) : predictAreas(session.initialPrompt, session.plan);
}

/**
 * How many batches may use the areas of one planned session while it waits for a running session. Bounded so the plan
 * is not starved: after that its areas hold again, and it waits at most for those batches.
 */
export const BACKFILLS_PER_WAITING_PLAN = 2;

const backfillKey = (sessionId: string) => `backfill:${sessionId}`;

function backfillCount(sessionId: string): number {
  return getAutopilotCounter(backfillKey(sessionId));
}

/** Whether a session holding areas has begun its work (or is starting now). */
function hasStarted(session: Session): boolean {
  return session.status === "executing" || holdsSlot(session);
}

export interface DispatchDeps {
  planRunner?: OneShotRunner;
  startAgent?: typeof startAgentInBackground;
  /** Git mode of the plan checkout (tests use real git). */
  gitMode?: GitRuntimeMode;
  /** Owner plan review: fakes for the one-shot and collectors. */
  owner?: OwnerRunDeps;
  /** The second check of set-aside mentions: a fake for its one-shot. */
  judgeRunner?: OneShotRunner;
}

/** Why a session cannot start right now: the builder's model is refused, no free slot, or another running session changes the same area. */
export function startBlocker(session: Session): string | undefined {
  const refused = roleModelHold(session.projectId, "builder");
  if (refused) {
    return refused;
  }
  const capacity = sessionCapacity(session.projectId, session.id);
  if (capacity.available <= 0) {
    return describeCapacityShortfall(capacity);
  }
  const areas = sessionAreas(session);
  // Finished work that waits for the owner may wait a day. Only work known to change the same code waits with it, and a
  // file that several sessions may change at once (SHAREABLE_AREAS) does not count.
  const others = activeSessions(session.projectId, session.id).filter((other) => !waitsForOwner(other) || sharesArea(areas, sessionAreas(other).filter((area) => !SHAREABLE_AREAS.has(area))));
  const conflict = firstConflict(areas, others.map((other) => sessionAreas(other)));
  if (conflict) {
    const other = others[conflict.index];
    return conflict.overlap === "unknown"
      ? `Waiting for ${other.id}: the app cannot tell which parts of the code one of them changes, so they run one after the other.`
      : `Waiting for ${other.id}: both change ${conflict.overlap}${SHAREABLE_AREAS.has(conflict.overlap) ? ` (at most ${SHAREABLE_AREAS.get(conflict.overlap)} sessions at once)` : ""}.`;
  }
  return undefined;
}

export type StartOutcome = "started" | "waiting" | "failed";

/** When the next failed start may be retried, for the project's waiting sessions. */
export function nextStartRetry(projectId: string, now: Date = new Date()): Date | undefined {
  const times = listSessionsForProject(projectId)
    .filter((session) => session.status === "approved" && session.autoStart)
    .map((session) => startNotBefore(session.id))
    .filter((time) => time > now.getTime());
  return times.length ? new Date(Math.min(...times)) : undefined;
}

/**
 * Starts an approved session now, or queues it when the project's session limit is reached or a running session works
 * on the same area. A session whose start is already in progress is left to it. Returns what happened.
 */
export async function startOrQueueSession(sessionId: string, deps: DispatchDeps = {}): Promise<StartOutcome> {
  const session = getSessionById(sessionId);
  if (!session) {
    return "failed";
  }
  if (session.status === "executing" || isSlotReserved(sessionId)) {
    return "started";
  }
  if (session.status !== "approved") {
    return "failed";
  }
  // When it was first queued: kept across passes and failed starts. One queued before this was recorded counts from
  // its creation.
  const waitingSince = session.waitingSince ?? (session.autoStart ? session.createdAt : new Date().toISOString());
  // New work is paused: the approved session waits and starts when the pause ends (startProjectWaitingSessions).
  if (isDispatchPaused(session.projectId)) {
    patchSession(sessionId, { autoStart: true, waitReason: PAUSED_WAIT_REASON, waitingSince });
    return "waiting";
  }
  const blocker = startBlocker(session);
  if (blocker) {
    patchSession(sessionId, { autoStart: true, waitReason: blocker, waitingSince });
    return "waiting";
  }
  // Hold the slot while the agent starts (worktree, login check): a second start must see it as taken.
  reserveSlot(sessionId);
  try {
    patchSession(sessionId, { autoStart: false, waitReason: undefined });
    const result = await (deps.startAgent ?? startAgentInBackground)({ sessionId });
    if (!result.ok) {
      patchSession(sessionId, { autoStart: true, waitReason: result.reason, waitingSince });
      const limited = noteUsageLimit(result.reason);
      if (!result.hostOutdated) noteStartFailure(sessionId); // a host that is too old is no failure of this session
      // A fixed word, not the reason: that can be git's or the agent host's own text. The session keeps it as what it waits for.
      const failure = limited ? "usage_limit" : result.authUnavailable ? "auth_unavailable" : result.modelRefused ? "model_refused" : result.hostOutdated ? "host_outdated" : result.hostUnreachable ? "host_unreachable" : "not_started";
      logger.warn("could not start an approved session", { projectId: session.projectId, sessionId, failure });
      return "failed";
    }
    clearStartFailure(sessionId);
    patchSession(sessionId, { waitingSince: undefined });
    withdrawGiveWayQuestion(session);
    return "started";
  } finally {
    releaseSlot(sessionId);
  }
}

/**
 * Starts one project's waiting sessions, oldest first. The caller holds the project's dispatch lock. `force` (a person
 * asked) skips the delay after a failed start.
 */
export async function startProjectWaitingSessions(projectId: string, deps: DispatchDeps = {}, options: { force?: boolean } = {}): Promise<string[]> {
  const started: string[] = [];
  // The agent host or the subscription was unavailable a moment ago: the sessions stay queued and are tried again later.
  // New work is paused: approved sessions wait for the pause to end.
  if (!mayAttemptHostWork() || usageLimitedUntil() || isDispatchPaused(projectId)) {
    return started;
  }
  const waiting = listSessionsForProject(projectId)
    .filter((session) => session.status === "approved" && session.autoStart)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const session of waiting) {
    if (isSlotReserved(session.id) || (!options.force && (startNotBefore(session.id)) > Date.now())) {
      continue;
    }
    const outcome = await startOrQueueSession(session.id, deps);
    if (outcome === "started") {
      started.push(session.id);
      recordAutopilotEvent({
        projectId,
        ruleId: "task_dispatch",
        kind: "automatic",
        summary: `Started the waiting session ${session.id}`,
        outcome: "A session slot was free and no running session works on the same area.",
        refs: { sessionId: session.id }
      });
    }
  }
  return started;
}

/** Starts waiting sessions of every project. A project being dispatched right now is skipped: its pass does this. */
export async function startWaitingSessions(deps: DispatchDeps = {}): Promise<string[]> {
  const started: string[] = [];
  for (const projectId of listAutopilotProjectIds()) {
    if (isProjectLocked(projectId)) {
      continue;
    }
    started.push(...(await withProjectLock(projectId, () => startProjectWaitingSessions(projectId, deps))));
  }
  return started;
}

export interface WaitingBatch {
  taskIds: string[];
  title: string;
  areas: string[];
  reason: string;
  /** The session whose areas hold the batch back, and the reason up to its name; the project page adds its state. */
  blocker?: { sessionId: string; lead: string };
}

/** What the last dispatcher pass left waiting, and why (shown on the project page). */
export function getWaitingBatches(projectId: string): WaitingBatch[] {
  try {
    const parsed = JSON.parse(readMetadataValue(`dispatch_waiting:${projectId}`) ?? "[]") as WaitingBatch[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function recordWaitingBatches(projectId: string, waiting: WaitingBatch[]): void {
  writeMetadataValue(`dispatch_waiting:${projectId}`, JSON.stringify(waiting.slice(0, 20)));
}

export type DispatchResult = (
  | { status: "idle"; reason: string }
  | { status: "waiting"; reason: string }
  | { status: "asked"; decisionIds: string[] }
  | { status: "dispatched"; sessionId: string; taskIds: string[]; plan: "approved" | "asked" | "waiting"; also?: Array<{ sessionId: string; taskIds: string[]; plan: "approved" | "asked" | "waiting" }> }
  | { status: "failed"; reason: string; taskIds: string[]; /** What failed, as a fixed word: the only part of it that is logged. */ failure?: string }
) & {
  /** Why the pass ended this way, for the next-check cadence and the project page. */
  code?: ReasonCode;
  /** A moment the answer is known to change (a hold or a limit ends). */
  until?: string;
  /** Held when the plan's turn came: nothing was started, and an approval used up for it is given back. */
  heldBack?: true;
};

export function titleOfBatch(tasks: ImprovementTask[]): string {
  // Redacted before it is cut: a secret cut in half is no longer recognised.
  const description = redactText(tasks[0].description);
  return tasks.length === 1 ? description.slice(0, 80) : `${description.slice(0, 60)} (+${tasks.length - 1} more)`;
}

/**
 * Why no plan may be made for these tasks now, whoever asks for it: the project holds new tasks, or a slice comes before
 * the slices it is built on (no full stop: it ends a sentence). `launchBatch` checks it before the spend check, on every path to a start, and `makePlan` once more when the plan's turn comes.
 */
function startIsHeldBack(projectId: string, tasks: readonly ImprovementTask[]): { reason: string; code: ReasonCode } | undefined {
  if (areNewTasksHeld(projectId)) return { reason: NEW_TASKS_HELD_REASON.replace(/\.$/, ""), code: "tasks_held" };
  for (const task of tasks) {
    const reason = waitsForEarlierSlice(task);
    if (reason) return { reason: reason.replace(/\.$/, ""), code: "earlier_slice" };
  }
  return undefined;
}

const askedStartKey = (taskId: string) => `ask-start:${taskId}`;

/**
 * A batch would go over the budget: asks whether to allow it, reusing an open question about the same tasks whatever its
 * date. After "Not now" nothing is asked again that day and the tasks are held.
 */
function askBatchSpend(projectId: string, tasks: ImprovementTask[], spend: GateOutcome): DispatchResult {
  const ids = tasks.map((task) => task.id);
  const wanted = [...ids].sort().join(",");
  const open = findOpenSpendQuestion(projectId, (action) => action.type === "dispatch_tasks" && [...action.taskIds].sort().join(",") === wanted);
  if (open) {
    return { status: "asked", decisionIds: [open.id], code: "spend_limit" };
  }
  const { key, refused } = budgetQuestionKey(projectId, `spend:${ids.join(",")}:${new Date().toISOString().slice(0, 10)}`, "reject");
  if (refused) {
    const until = holdTasksForBudget(projectId, ids);
    return { status: "waiting", reason: "going over the budget was not allowed", code: "spend_limit", until };
  }
  withdrawBatchSpendQuestions(projectId, ids);
  const { item } = requestDecision({
    projectId,
    dedupeKey: key,
    title: `Over budget: ${titleOfBatch(tasks)}`,
    question: "Starting this work would go over your Claude budget. Do you want to allow it?",
    context: `${spend.reason}\n\nTasks: ${ids.join(", ")}. Approving lets this one go ahead; your limits stay as they are.`,
    options: [
      { id: "approve", label: "Allow it", description: "Start the work this once." },
      { id: "reject", label: "Not now", description: "Leave the tasks in the queue." }
    ],
    ruleId: spend.ruleId,
    action: { type: "dispatch_tasks", taskIds: ids },
    taskTexts: textsOf(tasks),
    basis: { reason: spend.reason }
  });
  return { status: "asked", decisionIds: [item.id], code: "spend_limit" };
}

/**
 * Turns one batch of tasks into a session: brief, plan, owner plan review, plan_approval gate, then start (or wait for
 * the checkout). The order is the change delivery workflow's (lib/workflows); the phases are below.
 * No plan is written over budget unless a person allowed it for every task (`spendApprovedAt`).
 */
export async function launchBatch(
  projectId: string,
  tasks: ImprovementTask[],
  deps: DispatchDeps = {},
  hooks: { onSessionCreated?: () => void } = {}
): Promise<DispatchResult> {
  const project = getProjectById(projectId);
  const actor = autopilotActorUserId(projectId);
  if (!project || !actor) {
    return { status: "failed", reason: "The project has no user for the autopilot to work as.", taskIds: tasks.map((task) => task.id), failure: "no_user" };
  }
  if (!hasUsableSetupRecord(projectId)) {
    return { status: "failed", reason: SETUP_RECORD_MESSAGE, taskIds: tasks.map((task) => task.id), failure: "setup_record" };
  }
  // Before the approval below is used up: held work keeps it.
  const heldBack = startIsHeldBack(projectId, tasks);
  if (heldBack) return { status: "waiting", ...heldBack };
  if (!tasks.every((task) => task.spendApprovedAt)) {
    const spend = checkSpend(loadPolicy(projectId).rules, projectId, estimateSessionCostUsd(projectId));
    if (spend.outcome === "ask") {
      return askBatchSpend(projectId, tasks, spend);
    }
  }
  const usedUp = new Map<string, ImprovementTask["startApproval"]>();
  for (const task of tasks) {
    if (task.askBeforeStart) incrementAutopilotCounter(askedStartKey(task.id));
    // Used by this start; one left from an earlier start is not this one's.
    const approval = getImprovementTask(task.id)?.startApproval;
    if (approval?.unused) usedUp.set(task.id, approval);
    if (approval) patchImprovementTask(task.id, { startApproval: approval.unused ? { ...approval, unused: undefined } : undefined });
  }
  const result = await launchDelivery(projectId, tasks, deps, hooks);
  // Held when its turn came (`makePlan`): nothing was started, so the approval is as unused as before.
  if (result.heldBack) {
    for (const [id, startApproval] of usedUp) {
      const task = getImprovementTask(id);
      // Every answer about its start since then, "Not now" included, replaced or removed what was left: that one stands.
      const left = task?.startApproval;
      const unanswered = left?.text === startApproval!.text && left.by === startApproval!.by && left.policy === startApproval!.policy;
      if (task?.status === "queued" && unanswered) patchImprovementTask(id, { startApproval });
    }
  }
  return result;
}

/** What a plan says about its own risk, kept with the run so the later phases can reassess it after a restart. */
export interface PlanFacts {
  planText: string;
  newRepositories: number;
  filesToModify: SessionPlanOk["plan"]["filesToModify"];
  changedPaths?: string[];
  /** What the owners contributed before the first plan was written. */
  owners?: PlanningOwners;
  /** Set by the owner review: what the advice on the plan question rests on. */
  advice?: AdviceBasis;
  /** Set by the owner review when a reviewer marked a reversal: the plan is not split and planned again by itself. */
  reversal?: boolean;
  /** A revision reached the planner's spending cap or turn limit: sent back, its tasks are planned one by one. */
  revisionStoppedAtCap?: boolean;
}

export interface PlanningOwners extends PlanConsult {
  /** Planned security document changes that weaken them or cannot be compared. */
  weakens: string[];
  /** The part of `weakens` that could not be compared. */
  unknown?: string[];
  /** The planned changes Security judges. Absent on runs saved before it: `weakens` then always asks. */
  documents?: PlannedDocument[];
}

function planFacts(plan: SessionPlanOk, owners?: PlanningOwners): PlanFacts {
  return { planText: plan.planText, newRepositories: plan.plan.newRepositories.length, filesToModify: plan.plan.filesToModify, changedPaths: plan.plan.changedPaths, owners };
}

interface MadePlan {
  result: SessionPlanResult;
  /** Set when there is no plan because no copy of the code could be prepared. */
  noCheckout?: true;
  /** Set when the tasks may not start any more now that their turn has come. */
  heldBack?: NonNullable<ReturnType<typeof startIsHeldBack>>;
  owners?: PlanningOwners;
  priorWork?: PriorWorkReference[];
}

/** Earlier work that looks like the queued tasks. A source that cannot be read is left out: planning goes on. */
function lookUpPriorWork(projectId: string, tasks: ImprovementTask[], checkout: { cwd: string; baseCommit?: string }, mode?: GitRuntimeMode): PriorWorkReference[] {
  try {
    const git = (args: string[]) => {
      const result = checkout.baseCommit ? runGit({ projectId, cwd: checkout.cwd, args, mode }) : undefined;
      return result?.ok ? result.value.stdout : "";
    };
    const commits = git(["log", "-n", "200", "--no-show-signature", "--format=%H%x09%s", `${checkout.baseCommit}`])
      .split("\n")
      .filter(Boolean)
      .map((line) => ({ sha: line.slice(0, line.indexOf("\t")), subject: line.slice(line.indexOf("\t") + 1) }));
    return findPriorWork(tasks, {
      deployed: listImprovementTasks("deployed").filter((task) => improvementTaskProjectId(task) === projectId),
      planText: git(["show", `${checkout.baseCommit}:IMPLEMENTATION_PLAN.md`]),
      commits
    });
  } catch (error) {
    logger.warn("could not compare queued tasks with earlier work", { projectId, error: serializeError(error) });
    return [];
  }
}

/**
 * Whether a timed-out first plan may be run once more, read when the retry would start: no retry while new work is
 * paused, while new tasks are on hold, under a usage limit or over budget (unless a person allowed the spend for every task). The budget counts every
 * batch of the project being planned, as the dispatch pass does. It cannot see the timed-out run's cost: none is recorded.
 */
function mayRetryPlan(projectId: string, taskIds: string[]): boolean {
  if (isDispatchPaused(projectId) || areNewTasksHeld(projectId) || usageLimitedUntil() || usageLimitUnreadable()) return false;
  if (taskIds.every((id) => getImprovementTask(id)?.spendApprovedAt)) return true;
  const planning = [...batchesBeingPlanned].filter((batch) => batch.projectId === projectId).length;
  const spend = checkSpend(loadPolicy(projectId).rules, projectId, estimateSessionCostUsd(projectId) * Math.max(1, planning));
  return spend.outcome !== "ask";
}

/** Writes one plan. The first one consults the owners; a revision reuses what they said then. */
function makePlan(
  projectId: string,
  tasks: ImprovementTask[],
  brief: string,
  deps: DispatchDeps,
  revision?: { refinement: string; rejectedPlan: string; ownerAdvice?: string; priorWork?: PriorWorkReference[]; agentId?: string }
): Promise<MadePlan> {
  const project = getProjectById(projectId)!;
  const actor = autopilotActorUserId(projectId)!;
  const failed = (reason: string): MadePlan => ({ result: { ok: false, reason, authUnavailable: false } });
  // Plans run in their own lane of the background job queue, so they never wait behind long playbook runs.
  return runInPlanLane(`plan:${projectId}:${tasks.map((task) => task.id).join(",")}`, projectId, async (): Promise<MadePlan> => {
    // Read again: the plan may have waited for others since the batch was chosen. A revision belongs to work under way.
    const heldBack = revision ? undefined : startIsHeldBack(projectId, tasks);
    if (heldBack) return { ...failed(heldBack.reason), heldBack };
    const held = roleModelHold(projectId, "planner");
    if (held) return { result: { ok: false, reason: held, authUnavailable: false, modelRefused: true } };
    // Prepared when the plan's turn comes, so it reads the latest accepted work.
    const checkout = preparePlanCheckout({ projectId, userId: actor, brief, briefChoosesBranches: false, mode: deps.gitMode });
    if (!checkout.ok) {
      return { ...failed(checkout.reason), noCheckout: true };
    }
    try {
      let owners: PlanningOwners | undefined;
      if (!revision) {
        const consult = needsPlanningConsult(tasks)
          ? await consultPlanOwners(
              { projectId, brief, knownPaths: knownBatchPaths(tasks), asker: "dispatcher" },
              // A documentation batch must not breed another documentation task, or the two would loop.
              { ...deps.owner, repoRoot: deps.owner?.repoRoot ?? checkout.cwd, skipDocumentationTask: tasks.every((task) => task.type === "documentation_update") }
            )
          : { advice: "", unavailable: [] };
        owners = { ...consult, ...plannedSecurityChanges(projectId, tasks, checkout.cwd) };
      }
      // Looked up for the first plan; a revision reuses what was saved on the session.
      const priorWork = revision ? revision.priorWork : lookUpPriorWork(projectId, tasks, checkout, deps.gitMode);
      const result = await generateSessionPlan(
        {
          priorWork,
          projectId,
          projectName: project.name,
          prompt: brief,
          refinement: revision?.refinement ?? "",
          rejectedPlan: revision?.rejectedPlan,
          ownerAdvice: revision ? revision.ownerAdvice : owners?.advice,
          agentId: revision?.agentId,
          checkout,
          mayRetry: revision ? undefined : () => mayRetryPlan(projectId, tasks.map((task) => task.id))
        },
        deps.planRunner
      );
      return { result, owners, priorWork };
    } finally {
      checkout.release();
    }
  })
    .catch((error): MadePlan => failed(`Plan generation failed: ${error instanceof Error ? error.message : "unexpected error"}`))
    .then((planned) => planned ?? failed("These tasks are already being planned."));
}

export type PlanBatchResult = { ok: false; result: DispatchResult; reason: string } | { ok: true; session: Session; facts: PlanFacts };

/** One audit entry per task that looks done, so a person can check it. Nothing else changes. */
function recordPriorWork(projectId: string, sessionId: string, priorWork: readonly PriorWorkReference[]): void {
  for (const taskId of new Set(priorWork.map((entry) => entry.taskId))) {
    const matches = priorWork.filter((entry) => entry.taskId === taskId);
    recordAutopilotEvent({
      projectId,
      ruleId: "task_dispatch",
      kind: "recorded",
      summary: `${taskId} may already be done (${matches.map((entry) => entry.ref).join(", ")})`,
      outcome: `${sessionId} is asked to check first; nothing was closed or skipped. ${matches.map((entry) => `${entry.ref}: "${entry.excerpt}"`).join(" | ")}`,
      refs: { sessionId, taskIds: taskId }
    });
  }
}

/**
 * A plan reached the planner's spending cap or turn limit. The same plan again would likely cost as much and stop again,
 * so it is never retried as it is and nothing counts as a failure: several tasks go back to be planned one by one, and
 * for one task a person is asked at once. A going-over-budget answer was for this plan, so it is used up.
 */
function afterPlanCap(projectId: string, taskIds: string[], { cap, costUsd }: PlanCap): DispatchResult {
  const limit = describePlanCap(cap);
  const cost = costUsd === undefined ? "Its cost was not reported" : `It cost $${costUsd.toFixed(2)}`;
  // Declined, merged or taken elsewhere while the plan was written: left as it is.
  const tasks = taskIds.map((id) => getImprovementTask(id)).filter((task): task is ImprovementTask => task?.status === "queued" && !task.dispatchSessionId && task.dispatchState !== "declined");
  if (taskIds.length > 1) {
    for (const task of tasks) {
      patchImprovementTask(task.id, { planAlone: true, spendApprovedAt: undefined, requeuedAfter: "plan_cap", startApproval: approvalOfPart(task) });
      incrementAutopilotCounter(requeuedKey(task.id));
    }
    const ids = tasks.map((task) => task.id).join(",");
    recordAutopilotEvent({
      projectId,
      ruleId: "task_dispatch",
      kind: "automatic",
      summary: `Split ${taskIds.join(", ")}: one plan for all of them reached its ${limit}`,
      outcome: `${cost}, and there is no plan. ${ids ? `${ids} will be planned one by one.` : "None of the tasks is still waiting."}`,
      refs: { taskIds: taskIds.join(",") }
    });
    return { status: "waiting", reason: "One plan for all of these tasks reached its limit, so they are planned one by one.", code: "held" };
  }
  const [task] = tasks;
  if (!task) return { status: "idle", reason: "the tasks are no longer queued" };
  const { item } = requestDecisionAgain({
    projectId,
    dedupeKey: `plan-cap:${task.id}`,
    title: `Its plan reached the limit of one plan: ${task.description.slice(0, 80)}`,
    question: `The planner was stopped at its ${limit} for one plan, so there is no plan. Plan it again?`,
    context: `Task ${task.id}: ${task.description}\n\n${cost}. Another plan can cost up to about $${PLAN_MAX_BUDGET_USD} more and may stop at the same point. It is likelier to finish when the task asks for less, or when the planner has a cheaper model or less effort (Playbooks, Models and Effort).`,
    options: [
      { id: "approve", label: "Plan it again", description: `Spend up to about $${PLAN_MAX_BUDGET_USD} on another plan for this task.` },
      { id: "reject", label: "Drop the task", description: "Do not work on this task." }
    ],
    ruleId: "escalation",
    action: { type: "dispatch_tasks", taskIds: [task.id] },
    taskTexts: textsOf([task]),
    basis: { reason: "A plan for this task reached the limit of one plan, and the app does not pay for the same plan again on its own." }
  });
  patchImprovementTask(task.id, { dispatchState: "blocked", spendApprovedAt: undefined });
  return { status: "asked", decisionIds: [item.id], code: "decision_pending" };
}

/**
 * What a failed plan is called outside its delivery run. The planner's own reason can be Claude's or the CLI's text, of any
 * length, so it stays in the run's thread, which redacts and cuts it; logs, audit entries and results get these words.
 */
const PLAN_FAILURE_SENTENCES = {
  usage_limit: "The Claude subscription is used up for now; the tasks wait until it can be used again.",
  timeout: "The planner did not finish in time.",
  auth_unavailable: "The planner could not sign in to Claude.",
  no_checkout: "No copy of the code could be prepared for the planner.",
  instructions_unverified: "The project's instruction files (CLAUDE.md, AGENTS.md) could not be read and checked in its git repository, so no plan was asked for.",
  planner_failed: "The planner did not deliver a usable plan."
};

function describePlanFailure(planned: Extract<SessionPlanResult, { ok: false }>, limited: boolean, noCheckout?: true): { failure: string; said: string } {
  // This reason is one of the app's own sentences (lib/role-models.ts), and it names the setting a person has to change.
  const failure = planFailureCode(planned, limited, noCheckout);
  if (failure === "model_refused") return { failure, said: planned.reason };
  return { failure, said: `${PLAN_FAILURE_SENTENCES[failure]} The delivery run of these tasks holds the details.` };
}

/** What a person can do about work that keeps failing, by what the app last recorded of planning or starting this task. */
function retryAdvice(projectId: string, taskId: string): string {
  const last = listAutopilotAudit(projectId, 500).find((entry) => (entry.refs?.failure || entry.refs?.sessionId) && (entry.refs.taskIds ?? "").split(",").includes(taskId));
  return last?.refs?.failure === "instructions_unverified"
    ? `${PLAN_FAILURE_SENTENCES.instructions_unverified} Trying again fails the same way until that repository is repaired; the delivery run of this task names the commit.`
    : "Trying again may need Claude to be signed in or the plan to be simpler.";
}

/** Phase 1: write the plan and create the session that carries it. */
export async function planBatch(projectId: string, tasks: ImprovementTask[], deps: DispatchDeps = {}, hooks: { onSessionCreated?: () => void } = {}): Promise<PlanBatchResult> {
  const taskIds = tasks.map((task) => task.id);
  const actor = autopilotActorUserId(projectId)!;
  const allowedOverBudget = tasks.every((task) => task.spendApprovedAt);
  const brief = buildSessionBrief(tasks);
  const { result: planResult, noCheckout, heldBack, owners, priorWork } = await makePlan(projectId, tasks, brief, deps);
  if (heldBack) return { ok: false, result: { status: "waiting", ...heldBack, heldBack: true }, reason: heldBack.reason };
  if (!planResult.ok && planResult.stoppedAtCap) {
    return { ok: false, result: afterPlanCap(projectId, taskIds, planResult.stoppedAtCap), reason: planResult.reason };
  }
  if (!planResult.ok) {
    // Read from the planner's own text, which goes no further than the run (`describePlanFailure`).
    const limit = noteUsageLimit(planResult.reason);
    const { failure, said } = describePlanFailure(planResult, Boolean(limit), noCheckout);
    // Neither a used-up subscription nor a refused model is the task's fault: it waits, and nothing counts against its
    // retry limit. After a refused model no pass plans anything until a person sets another one (dispatchProject).
    for (const task of limit || planResult.modelRefused ? [] : tasks) {
      const attempts = (task.dispatchAttempts ?? 0) + 1;
      const holdUntil = new Date(Date.now() + backoffMs(attempts)).toISOString();
      patchImprovementTask(task.id, { dispatchAttempts: attempts, ...longerHold(task.id, holdUntil, "failure"), ...(planResult.timedOut ? { planTimeoutHoldUntil: holdUntil } : {}) });
      recordFailure("task", task.id);
    }
    recordAutopilotEvent({
      projectId,
      ruleId: "escalation",
      kind: "blocked",
      summary: `Could not plan work for ${taskIds.join(", ")}`,
      outcome: said,
      // `cause` tells whether two failures had the same reason, without holding it (lib/team-manager/detect.ts).
      refs: { taskIds: taskIds.join(","), failure, cause: planFailureCause(planResult.reason) }
    });
    return { ok: false, reason: planResult.reason, result: { status: "failed", reason: said, taskIds, failure, code: limit ? "usage_limit" : planResult.modelRefused ? "model_refused" : "failures", until: limit?.until.toISOString() } };
  }

  const session: Session = createSession({ projectId, userId: actor, initialPrompt: brief });
  setSessionPlan(session.id, planResult.planText, { summary: planResult.summary, refinement: "", planCommit: planResult.planCommit, planModel: planResult.planModel });
  patchSession(session.id, { type: "improvement", dispatchedTaskIds: taskIds, areas: planAreas(brief, planResult), priorWork: priorWork?.length ? priorWork : undefined });
  recordPriorWork(projectId, session.id, priorWork ?? []);
  if (allowedOverBudget) {
    // Covers one over-budget revision or restart of this approved work without asking again.
    allowSessionOverBudget(session.id);
  }
  for (const task of tasks) {
    patchImprovementTask(task.id, { status: "testing", dispatchSessionId: session.id, ...endedHold(task.id), spendApprovedAt: undefined, requeuedAfter: undefined });
  }
  withdrawBatchSpendQuestions(projectId, taskIds);
  hooks.onSessionCreated?.();
  return { ok: true, session, facts: planFacts(planResult, owners) };
}

/** A short fingerprint of the redacted reason, over as much of it as the Team Manager compared when the text itself was stored. */
const planFailureCause = (reason: string): string => createHash("sha256").update(oneLine(redactText(reason), 200)).digest("hex").slice(0, 12);

/** The files a batch changes as far as it is known: documentation changes and the plan's own list. */
function plannedPaths(tasks: ImprovementTask[], facts: PlanFacts): string[] {
  return [...knownBatchPaths(tasks), ...(facts.changedPaths ?? [])];
}

/** Hard stops of a plan: what its words say, and the protected files it says it changes. */
function planHardStops(facts: PlanFacts, paths: string[]): HardStopCategory[] {
  return [...new Set<HardStopCategory>([...detectHardStops(facts.planText), ...(diffHardStopPaths(paths).length ? (["policy_change"] as const) : [])])];
}

/**
 * The stops of one plan version: what the words and files say, then what the second check could not clear of the mentions
 * the words set aside. The check only adds to `stops`.
 */
async function addPlanStops(stops: Set<HardStopCategory>, facts: PlanFacts, paths: string[], judge: IntentJudge, notes: Set<string>): Promise<void> {
  planHardStops(facts, paths).forEach((stop) => stops.add(stop));
  if (paths.some(isMockupPath)) notes.add("It changes the approved mockups (screens/**), which only a person may approve.");
  const finding = await judge(facts.planText, stops);
  if (finding.stops.length) notes.add(describeIntentFinding(finding));
  finding.stops.forEach((stop) => stops.add(stop));
}

function intentJudge(sessionId: string, deps: DispatchDeps): IntentJudge {
  const projectId = getSessionById(sessionId)!.projectId;
  return createIntentJudge({ projectId, sessionId, rules: loadPolicy(projectId).rules, runner: deps.judgeRunner });
}

function withNotes(gate: GateOutcome, notes: ReadonlySet<string>): GateOutcome {
  return notes.size ? { ...gate, reason: `${gate.reason} ${[...notes].join(" ")}` } : gate;
}

/**
 * What is left of the planned weakening findings after the Security owner's review of this plan version: Security's
 * verdict per file decides (weakening-clearance.ts). Without such a review, every finding stays.
 */
function judgePlannedWeakening(projectId: string, facts: PlanFacts, decisions: readonly OwnerDecisionSummary[], materialCut: boolean): { weakens: string[]; cleared: WeakeningDecision["cleared"] } {
  const found = facts.owners?.weakens ?? [];
  const documents = facts.owners?.documents;
  const security = new Set(securityOwners(projectId).map((owner) => owner.id));
  const reviews = decisions.filter((decision) => security.has(decision.ownerId));
  if (!documents || !reviews.length) return { weakens: found, cleared: [] };
  const judged = reviews.map((review) =>
    decideWeakening({ documents, securityOwner: true, ownAnswer: review.decision, verdicts: review.weakeningVerdicts, materialCut })
  );
  // A Security review of a cut plan approves nothing: every planned finding stays and none is cleared.
  const approved = reviews.every((review) => review.decision === "approve" && !review.cutPlan);
  // A plan Security did not approve asks or is revised anyway: only the findings and Security's own doubts are repeated.
  const remaining = judged.flatMap((entry) => entry.remaining).filter((entry) => approved || entry.verdict);
  const weakens = [...(approved ? (facts.owners?.unknown ?? []) : found), ...remaining.map((entry) => `${entry.file} ${entry.why}`)];
  const cleared = approved && !weakens.length ? judged[0].cleared : [];
  return { weakens: [...new Set(weakens)], cleared };
}

/** What keeps a plan from starting on its own, whatever the policy says and whoever approved it. */
function planBlockers(
  projectId: string,
  facts: PlanFacts,
  tasks: readonly ImprovementTask[],
  sensitive: boolean,
  weakens: readonly string[] = facts.owners?.weakens ?? [],
  named: boolean = namesWeakening(facts.planText)
): string[] {
  const blockers: string[] = [];
  if (named) blockers.push("It says it weakens a check, or offers to, and only a person can accept that.");
  // A part of a split plan that had to ask still asks, whoever approves it now.
  blockers.push(...new Set(tasks.flatMap((task) => task.askPlanApproval?.reasons ?? [])));
  if (facts.owners?.unavailable.length) blockers.push(describeUnavailableOwners(facts.owners.unavailable));
  if (weakens.length) blockers.push(`It would weaken a security policy, or may: ${weakens.join(" | ")}.`);
  if (sensitive && !securityOwners(projectId).length) blockers.push("It changes security documents or the policy engine and there is no Security owner to review it.");
  return blockers;
}

function withBlockers(gate: GateOutcome, blockers: string[]): GateOutcome {
  if (!blockers.length) return gate;
  return gate.outcome === "ask"
    ? { ...gate, reason: `${gate.reason} ${blockers.join(" ")}` }
    : { outcome: "ask", ruleId: "plan_approval", reason: blockers.join(" ") };
}

/** The plan gate when the workflow has no owner review step: the same stops apply, without any owner's approval. */
export async function gatePlanWithoutReview(sessionId: string, facts: PlanFacts, deps: DispatchDeps = {}): Promise<PlanGate> {
  const session = getSessionById(sessionId)!;
  const projectId = session.projectId;
  const rules = loadPolicy(projectId).rules;
  const tasks = (session.dispatchedTaskIds ?? []).map((id) => getImprovementTask(id)).filter((task) => task !== undefined);
  const paths = plannedPaths(tasks, facts);
  const risk = assessPlanRisk({ newRepositories: facts.newRepositories, filesToModify: facts.filesToModify, text: `${facts.planText}\n${session.initialPrompt}` }, rules.risk);
  const sensitive = paths.some(isSensitivePath);
  const unreviewed = sensitive ? ["No owner reviewed this change to security documents or the policy engine."] : [];
  const stops = new Set<HardStopCategory>();
  const notes = new Set<string>();
  await addPlanStops(stops, facts, paths, intentJudge(sessionId, deps), notes);
  const base = withNotes(decidePlanApproval(rules, risk, { hardStops: [...stops] }), notes);
  const gate = withBlockers(base, [...planBlockers(projectId, facts, tasks, sensitive), ...unreviewed]);
  const parts = withoutPartialConsult(projectId, facts, tasks);
  return parts ? { ...gate, forParts: forParts(withBlockers(base, [...planBlockers(projectId, parts, tasks, sensitive), ...unreviewed])) } : gate;
}

/**
 * The facts without the partial planning consults that every part of a split would repeat on its own text, so that
 * sentence is not handed on to the parts (`PlanGate.forParts`). Undefined when there is none. A part that would not
 * consult that owner (ordinary documentation, or text that does not concern it) keeps the sentence.
 */
function withoutPartialConsult(projectId: string, facts: PlanFacts, tasks: readonly ImprovementTask[]): PlanFacts | undefined {
  const owners = facts.owners;
  if (!owners?.unavailable.some((owner) => owner.why === "partial")) return undefined;
  const again = tasks.map((task) => new Set(ownersToConsult(projectId, [task], buildSessionBrief([task]))));
  const repeated = (owner: PlanConsult["unavailable"][number]) => owner.why === "partial" && again.every((ids) => ids.has(owner.ownerId));
  if (!owners.unavailable.some(repeated)) return undefined;
  return { ...facts, owners: { ...owners, unavailable: owners.unavailable.filter((owner) => !repeated(owner)) } };
}

/** A cut review is said first, so the cap on the reason a split carries never drops it. */
function withCutFirst(gate: GateOutcome, line: string | undefined): GateOutcome {
  if (!line) return gate;
  return gate.outcome === "ask" ? { ...gate, reason: `${line} ${gate.reason}` } : { outcome: "ask", ruleId: "plan_approval", reason: line };
}

/** Only what a split hands to its parts: nothing starts or approves a plan from it. */
function forParts(gate: GateOutcome): NonNullable<PlanGate["forParts"]> {
  return { ask: gate.outcome === "ask", reason: gate.reason };
}

/** A plan's gate. `forParts` is set only when a planning consult was partial: what a split carries to its parts. */
export type PlanGate = GateOutcome & { forParts?: { ask: boolean; reason: string } };

export interface PlanReviewPhase {
  gate: PlanGate;
  ownerNote: string;
  facts: PlanFacts;
  decisions: OwnerDecisionSummary[];
  revisions: number;
  /** The owners still asked for these changes when the revisions ran out: plan again later with them instead of asking a person. */
  replan?: string[];
  /** The owners' escalations, weakening findings and requested changes; kept with each part if the plan is split. */
  concerns?: string[];
}

/** Plans for a task the owners may send back after their revisions run out before a person is asked. */
export const MAX_OWNER_REPLANS = 2;
/** How long tasks whose plan the owners sent back wait before they are planned again. */
export const OWNER_REPLAN_HOLD_MS = 30 * 60_000;

/**
 * Phase 2: owners review a risky plan in their area first. Under Balanced their approval replaces asking the user, unless
 * a hard stop applies: then the user is still asked, with what the owners said. Under "ask every plan" the user decides
 * anyway. When the owners ask for concrete changes, the plan is revised with their reasons and reviewed again (a
 * bounded number of times) instead of handing the user a decision the owners could settle among themselves; when they
 * still object, the tasks are planned again later with every owner's concerns before a person is asked. An owner that
 * objected keeps reviewing until it approves, and a hard stop found in any version stays. Plans that touch security
 * documents or the policy engine are reviewed under every policy.
 */
export async function reviewBatchPlan(projectId: string, sessionId: string, initial: PlanFacts, deps: DispatchDeps = {}): Promise<PlanReviewPhase> {
  const policy = loadPolicy(projectId);
  const session = getSessionById(sessionId)!;
  const brief = session.initialPrompt;
  const tasks = (session.dispatchedTaskIds ?? []).map((id) => getImprovementTask(id)).filter((task) => task !== undefined);
  let facts = initial;
  let risk: PlanRisk;
  const stops = new Set<HardStopCategory>();
  let sensitive = false;
  let protectedFiles = false;
  let gateCode = false;
  // Like a hard stop: a revision that drops the words does not clear it.
  let named = false;
  const judge = intentJudge(sessionId, deps);
  const notes = new Set<string>();
  const assess = async () => {
    const paths = plannedPaths(tasks, facts);
    risk = assessPlanRisk({ newRepositories: facts.newRepositories, filesToModify: facts.filesToModify, text: `${facts.planText}\n${brief}` }, policy.rules.risk);
    await addPlanStops(stops, facts, paths, judge, notes);
    sensitive ||= paths.some(isSensitivePath);
    // A plan that lists a protected file (policy engine, host safety list, workflow rules) changes it: owners never clear that.
    protectedFiles ||= diffHardStopPaths(paths).length > 0;
    gateCode ||= changesGateCode(paths);
    named ||= namesWeakening(facts.planText);
    return withNotes(decidePlanApproval(policy.rules, risk, { hardStops: [...stops] }), notes);
  };
  let gate: PlanGate = await assess();
  let ownerNote = "";
  let revisions = 0;
  let last: PlanReviewResult | undefined;
  const objectors = new Map<string, PlanObjection>();
  const decisions: OwnerDecisionSummary[] = [];
  let overBudget: string | undefined;
  // Owners that were shown a cut plan review every later version until they give a verdict on a whole one.
  const sawCut = new Set<string>();
  const flagged = () => gate.outcome === "ask" && policy.rules.planApproval !== "ask" && (risk.risky || stops.size > 0);
  // The plan version the last review judged, and whether Security was shown all it was asked about.
  let reviewed: PlanFacts | undefined;
  let questionCut = false;
  let questionChars = 0;
  while (sensitive || objectors.size || flagged()) {
    const question = facts.owners?.documents?.length ? weakeningQuestion(facts.owners.documents) : undefined;
    reviewed = facts;
    questionCut = Boolean(question?.cut);
    questionChars = redactText(question?.text ?? "").length;
    const review = await reviewPlanWithOwners(
      {
        securityMaterial: question?.text,
        projectId,
        sessionId,
        planText: facts.planText,
        brief,
        riskReasons: risk!.reasons,
        objectors: [...objectors.values()],
        requiredOwnerIds: [...new Set([...requiredPlanOwners(projectId, sensitive, [...stops]), ...sawCut])],
        hardStops: [...stops]
      },
      deps.owner
    );
    last = review;
    if (review.status === "none") break;
    decisions.push(...review.decisions);
    ownerNote = describeOwnerDecisions(review.decisions) + (review.status === "needs_user" ? `\n\nOwner recommendation: ${review.recommendation}` : "");
    for (const decision of review.decisions) {
      if (decision.cutPlan) sawCut.add(decision.ownerId);
      else if (decision.decision !== "unavailable") sawCut.delete(decision.ownerId);
      if (decision.decision === "approve") objectors.delete(decision.ownerId);
      if (decision.decision === "request_changes") {
        objectors.set(decision.ownerId, { ownerId: decision.ownerId, ownerName: decision.ownerName, reasons: decision.reasons ?? [decision.summary] });
      }
    }
    if (review.status === "approved") break;
    const verdicts = review.decisions.map((decision) => ({ ownerId: decision.ownerId, verdict: decision.decision }));
    const context = { projectId, sessionId, revision: revisions, limit: MAX_PLAN_REVISIONS, verdicts };
    if (!review.reasons?.length || revisions >= MAX_PLAN_REVISIONS) {
      logger.info("plan review escalated to a person", context);
      break;
    }
    const spend = checkSpend(policy.rules, projectId, estimateSessionCostUsd(projectId));
    if (spend.outcome === "ask") {
      if (!hasSpendAllowance(sessionId)) {
        overBudget = spend.reason;
        logger.info("a plan is not revised over budget", context);
        break;
      }
      // One "Allow it" covers one over-budget revision or restart, whether or not the revision succeeds.
      clearSpendAllowance(sessionId);
      recordAllowanceUse(projectId, sessionId, "revise its plan");
    }
    logger.info("revising a plan after owner review", { ...context, revision: revisions + 1 });
    const { result: revised } = await makePlan(projectId, tasks, brief, deps, {
      refinement: [
        "The owners of the affected areas reviewed the previous plan and asked for these changes. Address every one of them in the revised plan:",
        ...review.reasons.map((reason) => `- ${reason}`)
      ].join("\n"),
      rejectedPlan: facts.planText,
      ownerAdvice: facts.owners?.advice,
      priorWork: session.priorWork,
      agentId: session.agentId
    });
    if (!revised.ok) {
      logger.warn("could not revise a plan after owner review", context);
      if (revised.stoppedAtCap) facts = { ...facts, revisionStoppedAtCap: true };
      break;
    }
    // A person may have acted, or a manual plan job may be writing this session's plan, while this revision was made.
    const current = getSessionById(sessionId);
    if (!current || isPlanJobActive(current) || current.status !== "approved") {
      logger.info("a plan revision was not saved: the session is being planned or has moved on", { ...context, status: current?.status });
      break;
    }
    facts = planFacts(revised, facts.owners);
    revisions += 1;
    setSessionPlan(sessionId, revised.planText, { summary: revised.summary, refinement: "", planCommit: revised.planCommit, planModel: revised.planModel });
    patchSession(sessionId, { areas: planAreas(brief, revised) });
    recordAutopilotEvent({
      projectId,
      ruleId: "owner_review",
      kind: "automatic",
      summary: `Revised the plan of ${sessionId} with the owners' requested changes`,
      outcome: review.reasons.join(" | "),
      refs: { sessionId }
    });
    gate = await assess();
  }

  const lastReview = last && last.status !== "none" && reviewed === facts ? last.decisions : [];
  const weakening = judgePlannedWeakening(projectId, facts, lastReview, questionCut);
  const lastDecisions = last && last.status !== "none" ? last.decisions : [];
  // What the review adds to the plan's own blockers.
  const reviewBlockers: string[] = [];
  const cut = lastDecisions.filter((decision) => decision.cutPlan).map((decision) => decision.ownerName);
  const cutLine = cut.length ? `Only part of the plan was shown to: ${cut.join(", ")}.` : undefined;
  // A marked reversal is for a person: the plan is not revised or planned again by itself.
  const reversed = lastDecisions.some((decision) => decision.reversal);
  if (reversed) reviewBlockers.push(reversalNote(lastDecisions));
  // An owner's own escalation: an approval the app did not count is said by the line above.
  const escalated = (decision: OwnerDecisionSummary) => decision.decision === "escalate" && !decision.convertedApproval;
  if (last?.status === "needs_user" && !last.reasons && last.decisions.some((decision) => escalated(decision) || decision.decision === "unavailable")) {
    reviewBlockers.push("An owner escalated the plan or could not review it.");
  }
  const ownBlockers = (planned: PlanFacts) => planBlockers(projectId, planned, tasks, sensitive, weakening.weakens, named);
  const blockers = [...ownBlockers(facts), ...reviewBlockers];
  const gated = (from: GateOutcome, added: string[]) => withCutFirst(withBlockers(from, added), cutLine);
  const parts = withoutPartialConsult(projectId, facts, tasks);
  // A partial consult is not a missing owner: requested changes are still sent back.
  const ownerMissing =
    Boolean(facts.owners?.unavailable.some((owner) => owner.why !== "partial")) ||
    (sensitive && !securityOwners(projectId).length) ||
    lastDecisions.some((decision) => decision.decision === "unavailable");
  // Only a change request on the final version counts: an owner that asked for changes earlier and now escalates is
  // asking for a person, not for another plan.
  const changesAsked = lastDecisions.some((decision) => decision.decision === "request_changes");
  // Escalations and possible weakening first, so a cap on stored notes never drops them.
  const concerns = [
    ...lastDecisions
      .filter((decision) => decision.decision === "escalate")
      .map((decision) => `${decision.ownerName} (asked for a person): ${decision.summary}${decision.recommendation ? ` Recommendation: ${decision.recommendation}` : ""}`),
    ...(last?.status === "needs_user" ? [`The owners' recommendation: ${last.recommendation}`] : []),
    ...(weakening.weakens.length ? [`It would weaken a security policy, or may: ${weakening.weakens.join(" | ")}.`] : []),
    // An approval of a cut plan is none: its owner is still here, with its requests.
    ...[...objectors.values()].flatMap((objection) => objection.reasons.map((reason) => `${objection.ownerName}: ${reason}`))
  ];
  if (objectors.size && changesAsked && !reversed && !overBudget && !ownerMissing && policy.rules.planApproval !== "ask" && tasks.every((task) => (task.ownerReplans ?? 0) < MAX_OWNER_REPLANS)) {
    // An owner still asks for changes after the revisions ran out: plan again later with every owner's concerns instead of
    // asking a person now, even when a person would also be asked (a hard stop, an escalation, a possible weakening). The
    // person then decides on the final plan, not on one the owners already sent back. Nothing is approved here; the next
    // plan meets every gate again, and after MAX_OWNER_REPLANS sends a person is asked.
    const replan = concerns.filter((note) => !note.startsWith("The owners' recommendation: "));
    // What would have made this plan ask, had it not been sent back: a split of it carries that.
    const sentBack = lastDecisions.some(escalated) ? ["An owner escalated the plan."] : [];
    const wouldAsk: PlanGate = gated(gate, [...blockers, ...sentBack]);
    if (parts) wouldAsk.forParts = forParts(gated(gate, [...ownBlockers(parts), ...reviewBlockers, ...sentBack]));
    return { gate: wouldAsk, ownerNote, facts, decisions, revisions, replan, concerns };
  }
  recordClearedWeakening({ projectId, sessionId, where: "Plan", cleared: weakening.cleared });
  const unsettled = [
    ...(overBudget ? [`The plan was not revised as the owners asked. ${overBudget}`] : []),
    ...(objectors.size ? [`Still asking for changes: ${[...objectors.values()].map((objection) => objection.ownerName).join(", ")}.`] : [])
  ];
  blockers.push(...unsettled);
  // The UX Designer's approval never stands in for asking a person: neither alone on a plan, nor for its own documents.
  const ux = new Set(uxDesigners(projectId).map((owner) => owner.id));
  const approvedByOthers = last?.status === "approved" && last.decisions.some((decision) => !ux.has(decision.ownerId));
  const documentationOnly = tasks.length > 0 && tasks.every((task) => task.type === "documentation_update" && task.ownerApproved && !ux.has(task.ownerPlaybookId ?? ""));
  const base: GateOutcome = gate;
  let byApproval: GateOutcome | undefined;
  if (base.outcome === "ask" && !stops.size && policy.rules.planApproval !== "ask") {
    if (approvedByOthers) {
      byApproval = { outcome: "auto", ruleId: "plan_approval", reason: "The owners of the affected areas approved this plan, so you were not asked." };
    } else if (documentationOnly) {
      byApproval = { outcome: "auto", ruleId: "plan_approval", reason: "The owner approved this documentation change." };
    }
  }
  if (blockers.length || cutLine) {
    gate = gated(gate, blockers);
  } else if (byApproval) {
    gate = byApproval;
  } else if (gate.outcome === "ask" && stops.size && policy.rules.planApproval !== "ask" && last?.status === "approved") {
    gate = clearStopsOnPlan(projectId, sessionId, gate, [...stops], last.decisions, protectedFiles, gateCode);
  }
  if (parts) {
    // The same decision without the partial consult. No stop is cleared for it, so a stop still asks.
    const carried = [...ownBlockers(parts), ...reviewBlockers, ...unsettled];
    gate = { ...gate, forParts: forParts(carried.length || cutLine ? gated(base, carried) : (byApproval ?? base)) };
  }
  // Past this the owners were shown a cut plan (`reviewPlanWithOwners`); counting short only withholds a suggestion.
  const planShownInFull = !questionCut && redactText(facts.planText).length + questionChars <= MAX_MATERIAL_CHARS - 1000;
  const advice: AdviceBasis = {
    owners: [
      ...lastReview.map((decision) => ({ ownerName: decision.ownerName, decision: decision.decision, summary: decision.summary, ...(decision.cutPlan ? { partial: true } : {}) })),
      ...(facts.owners?.unavailable ?? []).map((owner) => ({
        ownerName: owner.ownerName,
        decision: "unavailable" as const,
        ...(owner.why === "partial" ? { partial: true, summary: "When consulted before planning, it was not given all of the work." } : { summary: "It was not consulted before planning." })
      }))
    ],
    nothingBlocks: Boolean(approvedByOthers) && !blockers.length && !cutLine && !stops.size && planShownInFull,
    reason: gate.reason,
    risk: assessedRisk(risk!.reasons)
  };
  return { gate, ownerNote, facts: { ...facts, advice, ...(reversed ? { reversal: true } : {}) }, decisions, revisions, concerns };
}

/** Owners who must review a plan: Security for security documents; Security and the Architect for a stop they may clear. */
function requiredPlanOwners(projectId: string, sensitive: boolean, stops: readonly HardStopCategory[]): string[] {
  const clearable = stops.some((stop) => OWNER_CLEARABLE_STOPS.has(stop));
  const owners = [...(sensitive || clearable ? securityOwners(projectId) : []), ...(clearable ? architectOwners(projectId) : [])];
  return [...new Set(owners.map((owner) => owner.id))];
}

/**
 * Every owner approved a plan that has hard stops. The stops are cleared when the Security owner found that the plan only
 * mentions each one, or only makes it stricter (`clearStopsByOwners`), a Security owner and an Architect took part, and the plan lists no protected
 * file. A cleared stop is recorded in the audit list and in a daily attention item, so a person can check it later.
 */
function clearStopsOnPlan(
  projectId: string,
  sessionId: string,
  gate: GateOutcome,
  stops: HardStopCategory[],
  decisions: readonly OwnerDecisionSummary[],
  protectedFiles: boolean,
  gateCode: boolean
): GateOutcome {
  const security = new Set(securityOwners(projectId).map((owner) => owner.id));
  const architects = new Set(architectOwners(projectId).map((owner) => owner.id));
  const missing: string[] = [];
  if (protectedFiles) missing.push("it lists a protected file (the policy engine and the code that decides when you are asked, the security policy, the host safety list, the workflow rules, the mockups in screens/** or a .gitattributes file)");
  if (!decisions.some((decision) => security.has(decision.ownerId))) missing.push("no Security owner reviewed it");
  if (!decisions.some((decision) => architects.has(decision.ownerId))) missing.push("no Architect reviewed it");
  const findings = decisions.flatMap((decision) =>
    (decision.hardStops ?? []).map((finding) => ({ ...finding, category: finding.category as HardStopCategory, bySecurity: security.has(decision.ownerId), owner: decision.ownerName }))
  );
  const clearance = clearStopsByOwners(stops, findings, { changesGateCode: gateCode });
  for (const { category, why } of clearance.remaining) missing.push(`${HARD_STOPS[category].toLowerCase()}: ${why}`);
  if (missing.length) {
    return { ...gate, reason: `${gate.reason} The owners could not clear it: ${missing.join("; ")}.` };
  }
  const said = findings.map((finding) => `${finding.owner} on ${HARD_STOPS[finding.category]?.toLowerCase() ?? finding.category}: ${finding.finding === "acts" ? "does it" : finding.finding === "tightens" ? "does it, only stricter" : "only mentions it"} (${finding.reason})`);
  const labels = clearance.cleared.map((category) => HARD_STOPS[category].toLowerCase()).join("; ");
  recordAutopilotEvent({
    projectId,
    ruleId: "owner_cleared_stop",
    kind: "automatic",
    summary: `The owners cleared the safety stop on the plan of ${sessionId} (${labels})`,
    outcome: said.join(" | "),
    refs: { sessionId, stops: clearance.cleared.join(",") }
  });
  noteClearedStop(projectId, sessionId, labels, said);
  logger.info("owners cleared plan hard stops", { projectId, sessionId, stops: clearance.cleared });
  return {
    outcome: "auto",
    ruleId: "owner_cleared_stop",
    reason: `The plan names ${labels}, but the Security owner found that it only mentions ${clearance.cleared.length === 1 ? "it" : "them"} or only makes ${clearance.cleared.length === 1 ? "it" : "them"} stricter, and every owner approved, so you were not asked. It is listed for you to check.`
  };
}

/** One open item per project and day lists the cleared stops, so a person can check them without being asked first. */
function noteClearedStop(projectId: string, sessionId: string, labels: string, said: readonly string[]): void {
  // The owners' reasons were redacted when their verdict was read.
  noteSkippedQuestion({
    projectId,
    name: "Safety stops the owners cleared",
    intro: "Plans that ran without asking you because the Security owner found they only mention a safety topic or only make it stricter. Check any you doubt; the session page has the plan.",
    entry: `- ${sessionId} (${labels}): ${said.join("; ")}`,
    recommendation: "Read the owners' reasons. If one is wrong, stop that session and tell the operator, so the checklist in docs/security/policy.md can be fixed."
  });
}

/** Owner notes a task keeps for its next plan; three owners with 12 reasons each. */
const MAX_OWNER_NOTES = 36;

/**
 * The owners still asked for changes after the revisions: close the session, put its tasks back with the owners' notes for
 * the next plan, and count it. After MAX_OWNER_REPLANS sends, a person is asked instead (`reviewBatchPlan`).
 */
export function replanAfterOwnerReview(sessionId: string, notes: readonly string[], now: Date = new Date()): boolean {
  const session = getSessionById(sessionId);
  if (!session) return false;
  const tasks = (session.dispatchedTaskIds ?? []).map((id) => getImprovementTask(id)).filter((task): task is ImprovementTask => task?.dispatchSessionId === sessionId);
  if (!releaseRejectedSession(sessionId, AUTOPILOT_ACTOR, now, OWNER_REPLAN_HOLD_MS)) return false;
  const omitted = notes.length - MAX_OWNER_NOTES;
  const kept = omitted > 0 ? [...notes.slice(0, MAX_OWNER_NOTES), `…[${omitted} more owner notes omitted]`] : [...notes];
  for (const task of tasks) {
    // The joint review's notes are not send-back notes: they stay.
    patchImprovementTask(task.id, { ownerNotes: [...(task.ownerNotes ?? []).filter(isReviewNote), ...kept], ownerReplans: (task.ownerReplans ?? 0) + 1 });
  }
  recordAutopilotEvent({
    projectId: session.projectId,
    ruleId: "owner_review",
    kind: "automatic",
    summary: `The owners sent the plan of ${sessionId} back after its revisions; it is planned again with their notes`,
    outcome: notes.join(" | "),
    refs: { sessionId }
  });
  return true;
}

/** Whether the files a plan says it changes cover more code areas than one plan may. */
export function planIsOversized(facts: Pick<PlanFacts, "changedPaths">): boolean {
  return cappedAreas(areasFromPaths(facts.changedPaths ?? [])).length > MAX_BATCH_AREAS;
}

function sessionTasks(session: Session): ImprovementTask[] {
  return (session.dispatchedTaskIds ?? []).map((id) => getImprovementTask(id)).filter((task): task is ImprovementTask => task?.dispatchSessionId === session.id);
}

/** Owners' text kept with a task: redacted and bounded. */
function carriedText(text: string): string {
  return truncateAtSentence(redactText(text), 1200);
}

/** Whether the parts of a split plan must ask. */
function partsAsk(gate: PlanGate): boolean {
  return gate.forParts?.ask ?? gate.outcome === "ask";
}

/** A part of a plan that had to ask keeps why, and what the owners said; no later patch removes it. */
function carriedQuestion(sessionId: string, ids: readonly string[], review: Pick<PlanReviewPhase, "gate" | "concerns">) {
  return {
    askPlanApproval: {
      reasons: [carriedText(`The plan of ${sessionId} (tasks ${ids.join(", ")}), which this task was split from, had to ask: ${review.gate.forParts?.reason ?? review.gate.reason}`)],
      concerns: (review.concerns ?? []).map(carriedText)
    }
  };
}

/**
 * The owners sent an oversized plan back: its tasks are planned alone from now on. With several tasks that is a split,
 * so a plan that would have had to ask hands the question to every part, as `splitOversizedPlan` does.
 */
export function planSentBackTasksAlone(sessionId: string, review: Pick<PlanReviewPhase, "gate" | "concerns">): void {
  const session = getSessionById(sessionId);
  const tasks = session ? sessionTasks(session) : [];
  const ids = tasks.map((task) => task.id);
  const asked = tasks.length > 1 && partsAsk(review.gate);
  for (const task of tasks) patchImprovementTask(task.id, { planAlone: true, ...(asked ? carriedQuestion(sessionId, ids, review) : {}) });
}

/**
 * Splits an oversized plan of several tasks before anyone approves it: the session is closed and each task goes back to
 * the queue, with no new hold, to be planned alone. A plan that had to ask hands the question to every part first. A plan
 * that has started, or that a person approved, is left as it is; so is a single task, which cannot be split, and a plan
 * whose review holds a marked reversal, which a person decides before anything is planned again.
 */
export function splitOversizedPlan(sessionId: string, review: Pick<PlanReviewPhase, "gate" | "facts" | "concerns">): boolean {
  const session = getSessionById(sessionId);
  if (!session || review.facts.reversal || session.status !== "approved" || session.agentTurn || session.claudeRuntimeSessionId || isSlotReserved(sessionId)) return false;
  const tasks = sessionTasks(session);
  if (tasks.length < 2 || !planIsOversized(review.facts) || listPersonPlanApprovals(session).length) return false;
  const ids = tasks.map((task) => task.id);
  const asked = partsAsk(review.gate);
  // Written while the tasks are still in the session: if closing fails, the question is already with them.
  const approvals = new Map<string, ImprovementTask["startApproval"]>();
  for (const task of tasks) {
    const part = patchImprovementTask(task.id, { planAlone: true, ...(asked ? carriedQuestion(sessionId, ids, review) : {}) });
    approvals.set(task.id, approvalOfPart(task, part));
  }
  const requeue = () => {
    for (const task of tasks) {
      patchImprovementTask(task.id, { status: "queued", dispatchSessionId: undefined, ...endedHold(task.id), requeuedAfter: "split", startApproval: approvals.get(task.id) });
      incrementAutopilotCounter(requeuedKey(task.id));
    }
  };
  closeUnstartedPlan(session, "Its plan touched too many parts of the code, so it was split.", requeue, "split");
  recordAutopilotEvent({
    projectId: session.projectId,
    ruleId: "task_dispatch",
    kind: "automatic",
    summary: `Split the plan of ${sessionId}: it changes more than ${MAX_BATCH_AREAS} parts of the code`,
    outcome: `${ids.join(", ")} went back to the queue to be planned separately.${asked ? " Each still asks before it starts." : ""}`,
    refs: { sessionId, taskIds: ids.join(",") }
  });
  return true;
}

const requeuedKey = (taskId: string) => `requeued:${taskId}`;

/** Closes a plan that has not started and requeues its tasks as the caller says. */
function closeUnstartedPlan(session: Session, errorSummary: string, requeue: () => void, closedReason?: Session["closedReason"]): void {
  transitionSessionStatus(session.id, "failed", { errorSummary, skipReflection: true });
  patchSession(session.id, { autoStart: false, waitReason: undefined, waitingSince: undefined, ...(closedReason ? { closedReason } : {}) });
  // The tasks first: a cleanup step below that throws must not leave them on a closed session.
  requeue();
  clearStartFailure(session.id);
  releaseHostConversations(session.id);
  cleanupSessionWorktree(session.id);
  withdrawDecision(session.projectId, `plan:${session.id}`);
  withdrawGiveWayQuestion(session);
}

/** How long a planned session waits to start before the app asks whether it should give way. */
export const GIVE_WAY_AFTER_MS = 2 * 60 * 60_000;

/** A new number after each withdrawal or unused answer, so a later block is asked about again. */
const giveWayCountKey = (sessionId: string) => `release-asked:${sessionId}`;
const giveWayKey = (sessionId: string) => `release:${sessionId}:${getAutopilotCounter(giveWayCountKey(sessionId))}`;

function withdrawGiveWayQuestion(session: Pick<Session, "id" | "projectId">): void {
  const existing = findDecisionByKey(session.projectId, giveWayKey(session.id));
  if (existing?.status !== "open") return;
  withdrawDecision(session.projectId, giveWayKey(session.id));
  incrementAutopilotCounter(giveWayCountKey(session.id));
}

/** Whether a queued task starts without asking: its start was approved, or the dispatch gate says so. */
function startGate(policy: ReturnType<typeof loadPolicy>, task: ImprovementTask): GateOutcome {
  if (startIsApproved(task)) return { outcome: "auto", ruleId: "task_dispatch", reason: "Starting it was approved." };
  return askFirstGate([task]) ?? decideTaskDispatch(policy.rules, { type: task.type, priority: taskPriority(task), ownerApproved: task.ownerApproved }, { hardStops: task.ownerApproved ? detectHardStops(`${task.description}\n${task.proposedChange}`) : undefined });
}

interface GiveWayBlock {
  session: Session;
  waitedMs: number;
  blocked: TaskBatch[];
  /** Some of that work is also held back by other work, so releasing this plan may not start it at once. */
  alsoHeldElsewhere: boolean;
}

const batchPriority = (tasks: readonly ImprovementTask[]) => Math.max(...tasks.map(taskPriority));

/**
 * The planned sessions that should be asked about: approved and queued to start for more than GIVE_WAY_AFTER_MS, while a
 * ready queued batch of strictly higher priority is held back by their areas. Anything unreadable leaves a session out.
 */
function giveWayBlocks(projectId: string, queued: readonly ImprovementTask[], now: Date): GiveWayBlock[] {
  if (isDispatchPaused(projectId) || areNewTasksHeld(projectId)) return [];
  const policy = loadPolicy(projectId);
  const max = policy.rules.escalation.maxFailures;
  const ready = groupTasks(
    queued.filter((task) => !failedTooOften(task, max) && !isHeld(task, now) && startGate(policy, task).outcome === "auto")
  );
  if (!ready.length) return [];
  const yielding = new Set(plansWaitingForArea(projectId).filter((session) => backfillCount(session.id) < BACKFILLS_PER_WAITING_PLAN).map((session) => session.id));
  const holders = [
    ...sessionsHoldingAreas(projectId).map((session) => ({ id: session.id, areas: sessionAreas(session) })),
    ...[...batchesBeingPlanned].filter((batch) => batch.projectId === projectId && !batch.sessionCreated).map((batch) => ({ id: batch.title, areas: batch.areas }))
  ];
  return listSessionsForProject(projectId).flatMap((session): GiveWayBlock[] => {
    if (!session.dispatchedTaskIds?.length || session.status !== "approved" || !session.autoStart || holdsSlot(session) || planWaitsForPerson(session)) return [];
    // A plan that currently lets others use its areas holds nothing back.
    if (yielding.has(session.id)) return [];
    const waitedMs = now.getTime() - Date.parse(session.waitingSince ?? session.createdAt);
    if (!(waitedMs > GIVE_WAY_AFTER_MS)) return [];
    const tasks = sessionTasks(session);
    if (!tasks.length) return [];
    const priority = batchPriority(tasks);
    const mine = sessionAreas(session);
    const others = holders.filter((holder) => holder.id !== session.id).map((holder) => holder.areas);
    const blocked = ready.filter(
      (batch) =>
        batchPriority(batch.tasks) > priority &&
        (firstOverlap(batch.areas, mine, { sharing: true }) !== undefined || (!firstConflict(batch.areas, others) && firstConflict(batch.areas, [...others, mine]) !== undefined))
    );
    const alsoHeldElsewhere = blocked.some((batch) => firstConflict(batch.areas, others) !== undefined);
    return blocked.length ? [{ session, waitedMs, blocked, alsoHeldElsewhere }] : [];
  });
}

/** Raises the "Let it give way?" question where one is due, and withdraws those that no longer apply. Releases nothing. */
function syncGiveWayQuestions(projectId: string, queued: readonly ImprovementTask[], now: Date = new Date()): void {
  try {
    const blocks = giveWayBlocks(projectId, queued, now);
    const due = new Set(blocks.map((block) => block.session.id));
    for (const session of listSessionsForProject(projectId)) {
      if (session.dispatchedTaskIds?.length && !due.has(session.id)) withdrawGiveWayQuestion(session);
    }
    for (const { session, waitedMs, blocked, alsoHeldElsewhere } of blocks) {
      const tasks = sessionTasks(session);
      const title = titleOfBatch(tasks);
      const hours = Math.floor(waitedMs / 3_600_000);
      requestDecision({
        projectId,
        dedupeKey: giveWayKey(session.id),
        title: `Let it give way? ${title}`,
        question: "A plan that has not started is holding back more urgent work. Should it give way?",
        context: [
          `The plan "${title}" (${session.id}) has waited ${hours} hours to start.`,
          `It holds back more urgent work: ${blocked.map((batch) => `"${titleOfBatch(batch.tasks)}" (${batch.tasks.map((task) => task.id).join(", ")})`).join(", ")}.`,
          ...(alsoHeldElsewhere ? ["Some of that work also waits for other work in progress, so it may not start at once."] : []),
          planApprovalSentence(session),
          ...(tasks.some((task) => task.gaveWayAt) ? ["Its work has already given way once."] : []),
          "",
          `"Close Plan and Requeue" closes this plan and puts its tasks back in the queue for ${OWNER_REPLAN_HOLD_MS / 60_000} minutes; they are planned again after the urgent work. "Keep Waiting" leaves the plan as it is, and you are not asked again.`
        ].join("\n"),
        options: [
          { id: "release", label: "Close Plan and Requeue", description: "The urgent work can start; this work is planned again later." },
          { id: "keep", label: "Keep Waiting", description: "The plan stays queued and the urgent work waits for it." }
        ],
        ruleId: "give_way",
        link: `/projects/${projectId}/sessions/${session.id}`,
        action: { type: "release_plan", sessionId: session.id }
      });
    }
  } catch (error) {
    logger.error("checking for plans that should give way failed; nothing was released", { projectId, error: serializeError(error) });
  }
}

/**
 * A person said yes to "Let it give way?". The plan is released only if it still qualifies; checked and released with
 * no await in between, under the project lock. Returns false when nothing was changed.
 */
export async function releaseWaitingPlan(projectId: string, sessionId: string, actorUserId: string, now: Date = new Date()): Promise<boolean> {
  return withProjectLock(projectId, async () => {
    let block: GiveWayBlock | undefined;
    try {
      block = giveWayBlocks(projectId, queuedTasksFor(projectId), now).find((candidate) => candidate.session.id === sessionId);
    } catch (error) {
      logger.error("checking a plan before releasing it failed; nothing was released", { projectId, sessionId, error: serializeError(error) });
    }
    if (!block) {
      incrementAutopilotCounter(giveWayCountKey(sessionId));
      return false;
    }
    const tasks = sessionTasks(block.session);
    const holdUntil = new Date(now.getTime() + OWNER_REPLAN_HOLD_MS).toISOString();
    const requeue = () => {
      for (const task of tasks) {
        patchImprovementTask(task.id, { status: "queued", dispatchSessionId: undefined, ...longerHold(task.id, holdUntil, "gave_way"), gaveWayAt: now.toISOString(), requeuedAfter: "gave_way" });
        incrementAutopilotCounter(requeuedKey(task.id));
      }
    };
    closeUnstartedPlan(block.session, "It made way for more urgent work.", requeue, "gave_way");
    recordAutopilotEvent({
      projectId,
      actor: actorUserId,
      ruleId: "give_way",
      kind: "recorded",
      summary: `Closed ${sessionId}: it made way for more urgent work`,
      outcome: `${tasks.map((task) => task.id).join(", ")} went back to the queue, to be planned again after ${holdUntil.slice(0, 16).replace("T", " ")} UTC.`,
      refs: { sessionId }
    });
    logger.info("waiting plan gave way", { projectId, sessionId, userId: actorUserId });
    return true;
  });
}

/** Phase 3: ask the user when the plan_approval gate says so. */
export function askForPlanApproval(sessionId: string, review: Pick<PlanReviewPhase, "gate" | "ownerNote" | "facts">): { decisionId: string; result: DispatchResult } {
  const session = getSessionById(sessionId)!;
  const projectId = session.projectId;
  const taskIds = session.dispatchedTaskIds ?? [];
  const tasks = taskIds.map((id) => getImprovementTask(id)).filter((task) => task !== undefined);
  const carried = [...new Set(tasks.flatMap((task) => task.askPlanApproval?.concerns ?? []))];
  const concerns = carried.length ? `\n\nThe owners said this about the larger plan this was split from:\n${carried.map((note) => `- ${note}`).join("\n")}` : "";
  const { item } = requestDecision({
    projectId,
    dedupeKey: `plan:${sessionId}`,
    title: `Approve a plan: ${titleOfBatch(tasks)}`,
    question: "The app prepared a plan for these improvements. Should it go ahead?",
    context: `${review.gate.reason}${review.ownerNote}${concerns}\n\nPlan:\n${review.facts.planText}\n\nApproving starts the work in the background. Rejecting puts the tasks back in the queue.`,
    options: [
      { id: "approve", label: "Approve the plan", description: "Start the agent on this plan." },
      { id: "reject", label: "Reject", description: "Do not do this work now; the tasks go back in the queue." }
    ],
    ruleId: review.gate.ruleId,
    link: `/projects/${projectId}/sessions/${sessionId}`,
    action: { type: "approve_plan", sessionId },
    basis: review.facts.advice ?? { reason: review.gate.reason }
  });
  recordAutopilotEvent({
    projectId,
    ruleId: review.gate.ruleId,
    kind: "automatic",
    summary: `Planned ${titleOfBatch(tasks)}`,
    outcome: "Waiting for the plan to be approved.",
    refs: { sessionId, taskIds: taskIds.join(",") }
  });
  return { decisionId: item.id, result: { status: "dispatched", sessionId, taskIds, plan: "asked", code: "decision_pending" } };
}

/** Phase 4: start the agent on an approved plan, or queue it. */
export async function startApprovedBatch(sessionId: string, ruleId: string, deps: DispatchDeps = {}): Promise<DispatchResult> {
  const session = getSessionById(sessionId)!;
  const projectId = session.projectId;
  const taskIds = session.dispatchedTaskIds ?? [];
  const tasks = taskIds.map((id) => getImprovementTask(id)).filter((task) => task !== undefined);
  const started = await startOrQueueSession(sessionId, deps);
  recordAutopilotEvent({
    projectId,
    ruleId,
    kind: "automatic",
    summary: `Planned and approved the plan for ${titleOfBatch(tasks)}`,
    outcome:
      started === "started"
        ? "Agent started in the background."
        : started === "failed"
          ? // The reason can be git's or the agent host's own text: it stays with the session.
            "Approved; the agent could not be started yet and is tried again. The session's page says why."
          : `Approved; waiting: ${getSessionById(sessionId)?.waitReason ?? "no free session slot"}`,
    refs: { sessionId, taskIds: taskIds.join(",") }
  });
  return {
    status: "dispatched",
    sessionId,
    taskIds,
    plan: started === "started" ? "approved" : "waiting",
    code: started === "started" ? "dispatched" : started === "failed" ? "start_failed" : isDispatchPaused(getSessionById(sessionId)?.projectId ?? "") ? "paused" : "no_free_slot"
  };
}

/** The areas a planned session works on: the files its plan says it changes, else what the brief and plan mention. */
export function planAreas(brief: string, plan: { plan: { changedPaths?: string[] }; planText: string }): string[] {
  const changed = plan.plan.changedPaths ?? [];
  return changed.length ? areasFromPaths(changed) : predictAreas(brief, plan.planText);
}

/**
 * Batches being planned outside the project's dispatch lock. Planning a batch (the plan, the owners' review of it, a
 * re-plan) takes 5 to 40 minutes. A pass held the lock all that time, so no approved session could start and no other
 * batch could be chosen (2026-12-23, it-797). A pass now chooses its batches and marks their tasks under the lock, and
 * plans them after it lets go (an approved `dispatch_tasks` decision does the same). The mark (`dispatchState:
 * "planning"`) keeps these off the tasks: the next pass (`queuedTasksFor`), queue triage (which still merges a later
 * duplicate into the task), the record-task check of a pass, owners' task edits (lib/workflows/owners-review/apply.ts),
 * approved decisions and allowOverBudget. declineTasks and holdTasksForBudget never took the lock and still write to
 * the tasks as before. This list says which marks are live. A mark with no live entry was left by a restart and is cleared at
 * the next pass, as the interrupted plan itself is.
 */
interface BatchBeingPlanned {
  projectId: string;
  taskIds: string[];
  title: string;
  areas: string[];
  /** Once its session exists, the session itself holds the areas and its tasks carry its id. */
  sessionCreated: boolean;
  done: Promise<DispatchResult>;
}
const globalPlanning = globalThis as typeof globalThis & { __rfBatchesBeingPlanned?: Set<BatchBeingPlanned> };
const batchesBeingPlanned = (globalPlanning.__rfBatchesBeingPlanned ??= new Set<BatchBeingPlanned>());

function taskIdsBeingPlanned(projectId: string): Set<string> {
  return new Set([...batchesBeingPlanned].filter((batch) => batch.projectId === projectId).flatMap((batch) => batch.taskIds));
}

/**
 * A blocked task whose question was answered "go ahead" some time ago or withdrawn, with none open since: the start got
 * lost (the app stopped in between), or the task was blocked again without a question. It goes back to the queue, where
 * it is planned, or asked about again when it still fails too often. The caller holds the lock.
 */
function releaseAnsweredBlocks(projectId: string): void {
  const blocked = listImprovementTasks("queued").filter((task) => task.dispatchState === "blocked" && !task.dispatchSessionId && improvementTaskProjectId(task) === projectId);
  if (!blocked.length) return;
  const questions = listAttentionItems({ projectIds: [projectId] }).filter((item) => item.kind === "decision" && item.decision?.action.type === "dispatch_tasks");
  for (const task of blocked) {
    const about = questions.filter((item) => item.decision!.action.type === "dispatch_tasks" && item.decision!.action.taskIds.includes(task.id));
    if (about.some((item) => item.status === "open" || answerMayBeInProgress(item))) continue;
    // "Not now" on a budget question is no answer about the block. A withdrawn question got none.
    const asked = about.filter((item) => item.decision!.ruleId !== "spend");
    const last = asked.flatMap((item) => item.decision!.answer ?? []).sort((a, b) => a.answeredAt.localeCompare(b.answeredAt)).at(-1);
    if (!asked.length || (last && last.optionId !== "approve")) continue;
    patchImprovementTask(task.id, { dispatchState: undefined });
    logger.warn("a blocked task had no open question; it goes back to the queue", { projectId, taskId: task.id });
  }
}

/** Clears planning marks that no live batch owns (the app restarted while they were planned). The caller holds the lock. */
function clearStalePlanningMarks(projectId: string): void {
  const live = taskIdsBeingPlanned(projectId);
  for (const task of listImprovementTasks("all")) {
    if (task.dispatchState !== "planning" || improvementTaskProjectId(task) !== projectId || live.has(task.id)) continue;
    patchImprovementTask(task.id, { dispatchState: undefined });
    logger.info("stale planning mark cleared", { projectId, taskId: task.id });
  }
}

function clearPlanningMarks(taskIds: string[]): void {
  for (const id of taskIds) {
    if (getImprovementTask(id)?.dispatchState === "planning") patchImprovementTask(id, { dispatchState: undefined });
  }
}

/**
 * Marks the tasks, takes a planning slot and plans them in the background. The caller holds the project lock, so no
 * other dispatcher action sees the tasks or the slot count between choosing and marking; the planning runs without it.
 * The slot is counted until the batch's session exists (then the session counts), as a pass always did.
 */
function planOutsideLock(projectId: string, tasks: ImprovementTask[], areas: string[], launch: (onSessionCreated: () => void) => Promise<DispatchResult>): BatchBeingPlanned {
  const taskIds = tasks.map((task) => task.id);
  for (const id of taskIds) patchImprovementTask(id, { dispatchState: "planning" });
  const entry: BatchBeingPlanned = { projectId, taskIds, title: titleOfBatch(tasks), areas, sessionCreated: false, done: Promise.resolve({ status: "idle", reason: "" }) };
  batchesBeingPlanned.add(entry);
  reservePlanning(projectId);
  let reserved = true;
  const releaseSlot = () => {
    if (reserved) {
      reserved = false;
      releasePlanning(projectId);
    }
  };
  const onSessionCreated = () => {
    releaseSlot();
    entry.sessionCreated = true;
    clearPlanningMarks(taskIds);
  };
  entry.done = Promise.resolve()
    .then(() => launch(onSessionCreated))
    .catch((error): DispatchResult => {
      logger.error("launching a batch threw", { projectId, taskIds, error: serializeError(error) });
      return { status: "failed", reason: "The batch could not be started.", taskIds, code: "failures" };
    })
    .then((result) => {
      if (result.status === "failed") {
        logger.warn("dispatch failed", { projectId, taskIds: result.taskIds, code: result.code, failure: result.failure });
        holdAfterFailedLaunch(taskIds, new Date(), projectId);
      }
      return result;
    })
    .catch((error): DispatchResult => {
      logger.error("holding the tasks of a failed launch failed", { projectId, taskIds, error: serializeError(error) });
      return { status: "failed", reason: "The batch could not be started.", taskIds, code: "failures" };
    })
    .finally(() => {
      // The entry and the slot go first: a failed write below must not leave the batch "being planned" for good.
      batchesBeingPlanned.delete(entry);
      releaseSlot();
      try {
        // A split's tasks can already be in a newer batch: its marks are its own.
        const live = taskIdsBeingPlanned(projectId);
        clearPlanningMarks(taskIds.filter((id) => !live.has(id)));
      } catch (error) {
        logger.error("clearing planning marks failed; the next pass clears them", { projectId, taskIds, error: serializeError(error) });
      }
      // A slot and the batch's areas are free again, success or not: look at the queue. A failed batch's tasks are
      // held (by planBatch or holdAfterFailedLaunch) or paused by the usage limit, so this does not retry them.
      emitDispatchEvent(projectId, "planned");
    });
  return entry;
}

/** A batch planned outside the lock owns this task's "planning" mark (a mark without one was left by a restart). */
function isBeingPlanned(task: Pick<ImprovementTask, "id" | "dispatchState">, projectId: string): boolean {
  return task.dispatchState === "planning" && taskIdsBeingPlanned(projectId).has(task.id);
}

/**
 * A pass no longer sees how its batches' planning ends, so its own cadence cannot back off after a failure: a failed
 * launch holds its tasks for the usual backoff instead, unless the failure already did (a failed plan holds its tasks
 * in planBatch), and counts towards the escalation limit like a failed plan. Under a used-up subscription, or while the
 * planner's model is refused, nothing is counted, as planBatch counts nothing then either.
 */
export function holdAfterFailedLaunch(taskIds: string[], now: Date = new Date(), projectId?: string): void {
  if (usageLimitedUntil() || (projectId && roleModelHold(projectId, "planner"))) return;
  for (const id of taskIds) {
    const task = getImprovementTask(id);
    if (task?.status !== "queued" || task.dispatchSessionId || isHeld(ownHold(improvementTaskProjectId(task) ?? "", task), now)) continue;
    const attempts = (task.dispatchAttempts ?? 0) + 1;
    patchImprovementTask(id, { dispatchAttempts: attempts, ...longerHold(id, new Date(now.getTime() + backoffMs(attempts)).toISOString(), "failure") });
    recordFailure("task", id);
  }
}

/** Resolves once every batch being planned has finished. For tests. */
export async function waitForPlanningForTests(): Promise<void> {
  while (batchesBeingPlanned.size) {
    await Promise.allSettled([...batchesBeingPlanned].map((batch) => batch.done));
  }
}

export function queuedTasksFor(projectId: string): ImprovementTask[] {
  return listImprovementTasks("queued").filter(
    (task) =>
      SESSION_TASK_TYPES.has(task.type) &&
      improvementTaskProjectId(task) === projectId &&
      !task.dispatchState &&
      !task.dispatchSessionId &&
      // Probably already fixed: waits for a person's answer (lib/autonomy/queue-triage.ts).
      !task.suspectedFixedByTaskId
  );
}

/** Record tasks against the change log. When the check throws, those a person must be asked about are held. */
function checkRecordTasks(projectId: string, gitMode?: GitRuntimeMode, approvedTaskIds?: readonly string[]): ReturnType<typeof closeRecordedSecurityTasks> {
  try {
    return closeRecordedSecurityTasks(projectId, gitMode, approvedTaskIds);
  } catch (error) {
    logger.error("checking record tasks against the change log failed", { projectId, error: serializeError(error) });
    return holdUncheckedRecordTasks(projectId, approvedTaskIds);
  }
}

/**
 * One dispatcher pass for a project: starts up to min(project limit, global capacity) sessions at once. Batches are
 * chosen so that no two running batches change the same part of the code; the rest wait, with the reason recorded.
 */
/** How long a planned session may sit without its plan decision before it counts as interrupted. */
const INTERRUPTED_PLAN_MS = 10 * 60_000;

/**
 * Sessions whose planning was cut off (the app restarted between creating the session and asking about or starting its
 * plan): approved or refining, not waiting to start, no plan decision ever raised. They hold a planning slot and their
 * tasks forever. They are closed and their tasks go straight back to the queue (no new hold: nothing was wrong with them).
 */
export function releaseInterruptedPlans(projectId: string, now: Date = new Date()): string[] {
  const released: string[] = [];
  // A batch planned outside the lock may sit in its owners' review for longer than the limit: it is not interrupted.
  const live = taskIdsBeingPlanned(projectId);
  for (const session of listSessionsForProject(projectId)) {
    if (!session.dispatchedTaskIds?.length || (session.status !== "approved" && session.status !== "refining") || session.autoStart) continue;
    if (session.dispatchedTaskIds.some((taskId) => live.has(taskId))) continue;
    if (now.getTime() - Date.parse(session.updatedAt) < INTERRUPTED_PLAN_MS || findDecisionByKey(projectId, `plan:${session.id}`)) continue;
    transitionSessionStatus(session.id, "failed", { errorSummary: "Planning was interrupted (the app restarted); its tasks went back in the queue.", skipReflection: true });
    patchSession(session.id, { autoStart: false, waitReason: undefined });
    cleanupSessionWorktree(session.id);
    for (const taskId of session.dispatchedTaskIds) {
      if (getImprovementTask(taskId)?.dispatchSessionId === session.id) {
        patchImprovementTask(taskId, { status: "queued", dispatchSessionId: undefined, ...endedHold(taskId, now) });
      }
    }
    recordAutopilotEvent({
      projectId,
      ruleId: "escalation",
      kind: "automatic",
      summary: `Closed ${session.id}: its planning was interrupted`,
      outcome: "No plan decision was ever raised for it; its tasks went back in the queue.",
      refs: { sessionId: session.id }
    });
    logger.info("interrupted plan released", { projectId, sessionId: session.id });
    released.push(session.id);
  }
  return released;
}

/**
 * Chooses the batches that may start now, in priority order: each must be independent of what is in progress and of the
 * batches already chosen. It changes nothing: `backfilled` lists the waiting plans whose areas the chosen batches use.
 */
function chooseBatches(projectId: string, tasks: ImprovementTask[], slots: number) {
  // A planned session that waits for a running one is not changing anything yet: a few batches may use its areas
  // meanwhile (BACKFILLS_PER_WAITING_PLAN each), so one long session does not hold back everything that plan touches.
  const yielding = new Set(plansWaitingForArea(projectId).filter((session) => backfillCount(session.id) < BACKFILLS_PER_WAITING_PLAN).map((session) => session.id));
  const holders = [
    ...sessionsHoldingAreas(projectId).map((session) => ({ id: session.id, areas: sessionAreas(session) })),
    // A batch still being planned has no session yet: its predicted areas are taken all the same.
    ...[...batchesBeingPlanned].filter((batch) => batch.projectId === projectId && !batch.sessionCreated).map((batch) => ({ id: batch.title, areas: batch.areas }))
  ];
  // Counted here first: only the caller knows whether the choice is acted on.
  const backfilled: Array<{ sessionId: string; batch: string }> = [];
  const backfills = (sessionId: string) => backfillCount(sessionId) + backfilled.filter((entry) => entry.sessionId === sessionId).length;
  const chosen: TaskBatch[] = [];
  const waiting: WaitingBatch[] = [];
  const heldBack: TaskBatch[] = [];
  for (const batch of groupTasks(tasks)) {
    const active = holders.filter((holder) => !yielding.has(holder.id) || backfills(holder.id) >= BACKFILLS_PER_WAITING_PLAN);
    const others = [...active, ...chosen.map((other) => ({ id: titleOfBatch(other.tasks), areas: other.areas }))];
    const found = firstConflict(batch.areas, others.map((other) => other.areas));
    const conflict = found && { other: others[found.index], overlap: found.overlap };
    let reason: string | undefined;
    let blocker: WaitingBatch["blocker"];
    if (conflict) {
      const lead =
        conflict.overlap === "unknown"
          ? "The app cannot tell which parts of the code this changes, so they run one after the other, starting with"
          : SHAREABLE_AREAS.has(conflict.overlap)
            ? `Changes ${conflict.overlap}, which other work already changes (at most ${SHAREABLE_AREAS.get(conflict.overlap)} at once), like`
            : `Changes ${conflict.overlap}, like`;
      const session = getSessionById(conflict.other.id);
      if (session) {
        blocker = { sessionId: session.id, lead };
        reason = `${lead} "${session.id}", which ${hasStarted(session) ? "is in progress" : "has not started yet"}.`;
      } else {
        reason = `${lead} "${conflict.other.id}", which is being planned.`;
      }
    } else if (chosen.length >= slots) {
      reason = `No free session slot (${slots} at a time for this project).`;
    }
    // Work that made way stays behind the more urgent work it made way for, until that no longer waits.
    if (batch.tasks.some((task) => task.gaveWayAt) && heldBack.some((other) => batchPriority(other.tasks) > batchPriority(batch.tasks) && firstOverlap(batch.areas, other.areas) !== undefined)) {
      reason = "Made way for more urgent work. It starts after that work no longer needs the same parts of the code.";
      blocker = undefined;
    }
    if (reason) {
      heldBack.push(batch);
      waiting.push({ taskIds: batch.tasks.map((task) => task.id), title: titleOfBatch(batch.tasks), areas: batch.areas, reason, ...(blocker ? { blocker } : {}) });
    } else {
      chosen.push(batch);
      for (const holder of holders.filter((candidate) => yielding.has(candidate.id) && firstConflict(batch.areas, [candidate.areas]))) {
        backfilled.push({ sessionId: holder.id, batch: titleOfBatch(batch.tasks) });
      }
    }
  }
  return { chosen, waiting, backfilled };
}

/**
 * `outsideLock`: the caller holds the project lock only while batches are chosen. Chosen batches are marked and planned
 * in the background (`planOutsideLock`), and the result says they are being planned. Without it the call waits for the
 * planning, as tests and one-off callers expect.
 */
export async function dispatchProject(projectId: string, deps: DispatchDeps = {}, options: { outsideLock?: boolean } = {}): Promise<DispatchResult> {
  clearStalePlanningMarks(projectId);
  releaseInterruptedPlans(projectId);
  if (isDispatchPaused(projectId)) {
    syncGiveWayQuestions(projectId, []);
    recordWaitingBatches(projectId, []);
    return { status: "waiting", reason: "new work is paused for this project", code: "paused" };
  }
  if (areNewTasksHeld(projectId)) {
    syncGiveWayQuestions(projectId, []);
    recordWaitingBatches(projectId, []);
    return { status: "waiting", reason: NEW_TASKS_HELD_REASON, code: "tasks_held" };
  }
  releaseAnsweredBlocks(projectId);
  try {
    // Merged designs become slice tasks before the queue is read, so a slice can be planned in this pass.
    createDesignSlices(projectId, { mode: deps.gitMode });
  } catch (error) {
    logger.error("queueing design slices failed", { projectId, error: serializeError(error) });
  }
  try {
    triageQueue(projectId, { gitMode: deps.gitMode });
  } catch (error) {
    logger.error("queue triage failed", { projectId, error: serializeError(error) });
  }
  try {
    // After triage, which may close a slice as a duplicate.
    syncSliceQuestions(projectId);
  } catch (error) {
    logger.error("asking about stuck design slices failed", { projectId, error: serializeError(error) });
  }
  const unchecked = checkRecordTasks(projectId, deps.gitMode).held;
  const policy = loadPolicy(projectId);
  // A held task is normally blocked already; one that could not be asked about is left out of this pass here.
  const queued = queuedTasksFor(projectId).filter((task) => !unchecked.includes(task.id));
  // Before the slot check: a plan can hold urgent work back while no new batch could be planned anyway.
  syncGiveWayQuestions(projectId, queued);
  if (!queued.length) {
    recordWaitingBatches(projectId, []);
    return { status: "idle", reason: "no queued tasks", code: "nothing_queued" };
  }
  const limitedUntil = usageLimitedUntil();
  if (limitedUntil) {
    recordWaitingBatches(projectId, []);
    return { status: "waiting", reason: "the Claude usage limit is reached", code: "usage_limit", until: limitedUntil.toISOString() };
  }
  const refused = roleModelHold(projectId, "planner");
  if (refused) {
    recordWaitingBatches(projectId, []);
    return { status: "waiting", reason: refused, code: "model_refused" };
  }
  const slots = planningSlots(projectId);
  if (slots <= 0) {
    const capacity = sessionCapacity(projectId);
    const reason = inFlightSessions(projectId).length >= capacity.projectLimit ? `this project already has ${capacity.projectLimit} session${capacity.projectLimit === 1 ? "" : "s"} in progress` : describeCapacityShortfall(capacity);
    recordWaitingBatches(
      projectId,
      groupTasks(queued).map((batch) => ({ taskIds: batch.tasks.map((task) => task.id), title: titleOfBatch(batch.tasks), areas: batch.areas, reason: `No free session slot: ${reason}.` }))
    );
    return { status: "waiting", reason: "no free session slot for this project", code: "no_free_slot" };
  }

  const max = policy.rules.escalation.maxFailures;
  const decisionIds: string[] = [];
  const ready: ImprovementTask[] = [];
  const asked: ImprovementTask[] = [];
  // Nothing is asked about these either: the answer could not start them.
  const delayed: WaitingBatch[] = [];
  const delay = (task: ImprovementTask, reason: string) => delayed.push({ taskIds: [task.id], title: titleOfBatch([task]), areas: batchAreas([task]), reason });
  for (const task of queued) {
    if (failedTooOften(task, max)) {
      // Every earlier question about it was answered or withdrawn, or the task would not be here: it is blocked anew. It is
      // marked after asking, so it cannot be blocked without a question.
      const { item } = requestDecisionAgain({
        projectId,
        dedupeKey: `escalate:task:${task.id}`,
        title: `Work keeps failing: ${task.description.slice(0, 80)}`,
        question: "The app tried to start this improvement several times and it failed each time, so it stopped. Try again?",
        context: `Task ${task.id}: ${task.description}\n\nIt failed ${Math.max(task.dispatchAttempts ?? 0, failureCount("task", task.id))} times in a row (your limit is ${max}). ${retryAdvice(projectId, task.id)}`,
        options: [
          { id: "approve", label: "Try again", description: "Put the task back in the queue and reset the failure count." },
          { id: "reject", label: "Drop the task", description: "Do not work on this task." }
        ],
        ruleId: "escalation",
        action: { type: "dispatch_tasks", taskIds: [task.id] },
        taskTexts: textsOf([task]),
        basis: { reason: "Work on this improvement failed too often for the app to try again on its own." }
      });
      patchImprovementTask(task.id, { dispatchState: "blocked" });
      decisionIds.push(item.id);
      continue;
    }
    if (isHeld(task)) {
      continue;
    }
    const earlierSlice = waitsForEarlierSlice(task);
    if (earlierSlice) {
      delay(task, earlierSlice);
      continue;
    }
    const gate = startGate(policy, task);
    (gate.outcome === "auto" ? ready : asked).push(task);
  }
  // Process work beyond its share waits, unless a person approved starting it. It waits only while other work can start
  // now: work that is on hold, waits for an earlier slice or an approval, or conflicts with work in progress does not count.
  if (chooseBatches(projectId, ready.filter((task) => !isProcessTask(task)), slots).chosen.length) {
    const limited = groupTasks(ready, 1).flatMap((batch) => batch.tasks).filter((task) => isProcessTask(task) && !startIsApproved(task));
    const planning = [...taskIdsBeingPlanned(projectId)].map((id) => getImprovementTask(id)).filter((task) => task !== undefined);
    const admitted = new Set(admitProcessTasks(projectId, limited, planning).map((task) => task.id));
    const overShare = new Set(limited.filter((task) => !admitted.has(task.id)).map((task) => task.id));
    for (const task of ready.splice(0)) {
      if (overShare.has(task.id)) delay(task, `This is work on the factory's own process, which is at most ${processSharePercent()}% of the tasks started in 24 hours while other work can start.`);
      else ready.push(task);
    }
  }

  if (ready.length) {
    const { chosen, waiting, backfilled } = chooseBatches(projectId, ready, slots);
    for (const { sessionId, batch } of backfilled) {
      incrementAutopilotCounter(backfillKey(sessionId));
      logger.info("batch uses the areas of a waiting plan", { projectId, waitingSessionId: sessionId, batch });
    }
    recordWaitingBatches(projectId, [...waiting, ...delayed]);
    if (waiting.length) {
      logger.info("batches waiting", {
        projectId,
        waiting: waiting.map((entry) => {
          const session = entry.blocker ? getSessionById(entry.blocker.sessionId) : undefined;
          return { title: entry.title, reason: entry.reason, ...(session ? { blockingSessionId: session.id, blockingSessionStarted: hasStarted(session) } : {}) };
        })
      });
    }

    if (!chosen.length) {
      const code: ReasonCode = waiting.some((entry) => entry.reason.startsWith("No free")) ? "no_free_slot" : "area_conflict";
      return { status: "waiting", reason: waiting[0]?.reason ?? "nothing can start yet", code };
    }
    // The spend guard looks at every batch cumulatively: the second parallel batch must fit the budget on top of the first.
    const affordable: TaskBatch[] = [];
    let spendAsked: DispatchResult | undefined;
    for (const batch of chosen) {
      // Batches still being planned have no session or spend yet: count them like the ones chosen in this pass.
      const planningNow = [...batchesBeingPlanned].filter((other) => other.projectId === projectId).length;
      const spend = checkSpend(policy.rules, projectId, estimateSessionCostUsd(projectId) * (planningNow + affordable.length + 1));
      // A person already allowed this batch to go over (and the first attempt did not get as far as a session).
      if (spend.outcome === "ask" && !batch.tasks.every((task) => task.spendApprovedAt)) {
        const answer = askBatchSpend(projectId, batch.tasks, spend);
        spendAsked = answer.status === "asked" ? { ...answer, decisionIds: [...decisionIds, ...answer.decisionIds] } : answer;
        break;
      }
      affordable.push(batch);
    }
    if (options.outsideLock && affordable.length) {
      // Each batch takes its planning slot now, under the lock, and is planned after the lock is let go.
      for (const batch of affordable) planOutsideLock(projectId, batch.tasks, batch.areas, (onSessionCreated) => launchBatch(projectId, batch.tasks, deps, { onSessionCreated }));
      const count = affordable.length;
      return { status: "waiting", reason: `Planning ${count} batch${count === 1 ? "" : "es"} in the background.`, code: "dispatched" };
    }
    // Plan and start the affordable batches side by side: the plan lane and the session limits do the throttling.
    // Planning takes minutes: hold the slots so a pass of another project does not plan past the global cap meanwhile.
    const started = await Promise.all(
      affordable.map(async (batch) => {
        reservePlanning(projectId);
        let held = true;
        const release = () => {
          if (held) {
            held = false;
            releasePlanning(projectId);
          }
        };
        try {
          return await launchBatch(projectId, batch.tasks, deps, { onSessionCreated: release });
        } catch (error) {
          logger.error("launching a batch threw", { projectId, error: serializeError(error) });
          return { status: "failed", reason: "The batch could not be started.", taskIds: batch.tasks.map((task) => task.id), code: "failures" } satisfies DispatchResult;
        } finally {
          release();
        }
      })
    );
    for (const result of started) {
      if (result.status === "failed") {
        logger.warn("dispatch failed", { projectId, taskIds: result.taskIds, code: result.code, failure: result.failure });
      }
    }
    const dispatched = started.filter((result): result is Extract<DispatchResult, { status: "dispatched" }> => result.status === "dispatched");
    if (dispatched.length) {
      const code: ReasonCode = dispatched.some((result) => result.code === "dispatched") ? "dispatched" : (dispatched[0].code ?? "dispatched");
      return { ...dispatched[0], code, also: dispatched.slice(1) };
    }
    return started[0] ?? spendAsked ?? { status: "idle", reason: "nothing to dispatch", code: "nothing_queued" };
  }

  recordWaitingBatches(projectId, delayed);
  // Only ask about queued tasks when nothing is open already: one question at a time, not one per task.
  if (asked.length) {
    const batch = groupTasks(asked)[0];
    const ids = batch.tasks.map((task) => task.id);
    const askFirst = askFirstGate(batch.tasks);
    const gate = askFirst ?? decideTaskDispatch(policy.rules, { type: batch.type, priority: taskPriority(batch.tasks[0]) });
    // A plan sent back or a failed start leaves such a task queued after its answer was used up: ask again, never stall.
    // Starts attempted, not task counters, which an approval resets: an answer is used up once work on it began.
    const attempts = askFirst ? batch.tasks.reduce((total, task) => total + getAutopilotCounter(askedStartKey(task.id)) + (task.ownerReplans ?? 0), 0) : 0;
    // A split or released task has used up the answer that started it: the count asks again.
    const requeues = batch.tasks.reduce((total, task) => total + getAutopilotCounter(requeuedKey(task.id)), 0);
    // After "Not now" on a budget question the earlier "Start the work" answer is used up: the count makes a new question.
    const budgetHolds = ids.reduce((total, id) => total + failureCount("spend_hold", id), 0);
    // Its "Start the work" may have been answered already: the budget question starts it.
    const spendQuestion = findOpenSpendQuestion(projectId, (action) => action.type === "dispatch_tasks" && action.taskIds.some((id) => ids.includes(id)));
    // Still waiting here some time after "Start the work" means that start ended without a session (a failed plan, a
    // pause, a restart), so the answer is used up.
    const item = spendQuestion ?? requestDecisionAgain({
      projectId,
      // A task a person kept or requeued may have dropped out of the earlier answer: ask once more.
      dedupeKey: `dispatch:${ids.join(",")}${batch.tasks.some((task) => task.triageKept) ? ":kept" : ""}${budgetHolds ? `:budget${budgetHolds}` : ""}${attempts ? `:again${attempts}` : ""}${requeues ? `:requeued${requeues}` : ""}`,
      title: `Start work on queued improvements: ${titleOfBatch(batch.tasks)}`,
      question: "There are queued improvements the app could start working on. Should it?",
      context: `${gate.reason}\n\n${batch.tasks
        .map((task) => `- ${task.id}: ${task.description}${task.askBeforeStart ? `\n  Proposed change: ${truncateAtSentence(task.proposedChange, 1500)}` : ""}`)
        .join("\n")}\n\nApproving makes a plan and starts the work (a plan approval may follow). Rejecting leaves these tasks alone.`,
      options: [
        { id: "approve", label: "Start the work", description: "Plan these improvements and start a session." },
        { id: "reject", label: "Not these", description: "Never ask about these tasks again." }
      ],
      ruleId: gate.ruleId,
      action: { type: "dispatch_tasks", taskIds: ids },
      taskTexts: textsOf(batch.tasks),
      basis: { reason: gate.reason }
    }, { mayBeInProgress: true }).item;
    decisionIds.push(item.id);
  }
  if (decisionIds.length) {
    return { status: "asked", decisionIds, code: "decision_pending" };
  }
  const held = queued.filter((task) => isHeld(task)).sort((a, b) => a.holdUntil!.localeCompare(b.holdUntil!));
  if (held.length) {
    const reasons = new Set(held.map((task) => task.holdReason));
    const code: ReasonCode = reasons.has("spend") ? "spend_limit" : reasons.has("failure") ? "failures" : "held";
    const timedOut = held.filter(isPlanTimeoutHold).length;
    const note = !timedOut ? "" : timedOut === held.length ? ": planning timed out" : ": planning timed out for some of them";
    return { status: "waiting", reason: `the queued tasks are on hold${note}`, code, until: held[0].holdUntil };
  }
  if (delayed.length) {
    return { status: "waiting", reason: delayed[0].reason, code: "earlier_slice" };
  }
  // What is left is blocked after repeated failures and waits for the answer to that question.
  return { status: "idle", reason: "nothing to dispatch", code: "decision_pending" };
}

/** Whether the task's current hold is the one a planning timeout set. Read-only reporting: no decision uses it. */
export function isPlanTimeoutHold(task: Pick<ImprovementTask, "holdUntil" | "planTimeoutHoldUntil">): boolean {
  return task.holdUntil !== undefined && task.planTimeoutHoldUntil === task.holdUntil;
}

export function isHeld(task: Pick<ImprovementTask, "holdUntil">, now: Date = new Date()): boolean {
  return Boolean(task.holdUntil) && task.holdUntil! > now.toISOString();
}

type Hold = Pick<ImprovementTask, "holdUntil" | "holdReason">;

/**
 * The hold to store when the app sets a new one: the longer of it and the stored one, which a person may have set. Under
 * the rollback's hold, which outlasts every other, the new one is also kept for the release (lib/dispatch/pause.ts).
 */
function longerHold(taskId: string, holdUntil: string, holdReason: ImprovementTask["holdReason"]): Hold {
  const stored = getImprovementTask(taskId);
  const projectId = stored?.holdUntil === ROLLBACK_HOLD_UNTIL ? improvementTaskProjectId(stored) : undefined;
  if (projectId) keepUnderRollback(projectId, taskId, { holdUntil, holdReason });
  return stored?.holdUntil && stored.holdUntil > holdUntil ? { holdUntil: stored.holdUntil, holdReason: stored.holdReason } : { holdUntil, holdReason };
}

/** The hold to store when the app clears one that has done its work: a hold that still runs stays. */
function endedHold(taskId: string, now: Date = new Date()): Hold {
  const stored = getImprovementTask(taskId);
  return stored && isHeld(stored, now) ? { holdUntil: stored.holdUntil, holdReason: stored.holdReason } : { holdUntil: undefined, holdReason: undefined };
}

let dispatching = false;

/** One pass over every project. A second call while one runs is a no-op. */
export async function runDispatcherOnce(deps: DispatchDeps = {}): Promise<Record<string, DispatchResult>> {
  const results: Record<string, DispatchResult> = {};
  if (dispatching) {
    return results;
  }
  dispatching = true;
  try {
    for (const projectId of listAutopilotProjectIds()) {
      try {
        const result = await withProjectLock(projectId, () => dispatchProject(projectId, deps));
        if (result.status !== "idle") {
          results[projectId] = result;
        }
      } catch (error) {
        logger.error("dispatcher failed for a project", { projectId, error: serializeError(error) });
      }
    }
  } finally {
    dispatching = false;
  }
  return results;
}

/** A session's work was accepted: its tasks are deployed, and the next batch can start. */
export function onSessionAccepted(sessionId: string): void {
  const session = getSessionById(sessionId);
  if (!session?.dispatchedTaskIds?.length) {
    return;
  }
  for (const taskId of session.dispatchedTaskIds) {
    if (getImprovementTask(taskId)?.dispatchSessionId === sessionId) {
      patchImprovementTask(taskId, { status: "deployed" });
      clearFailures("task", taskId);
    }
  }
  recordAutopilotEvent({
    projectId: session.projectId,
    ruleId: "task_dispatch",
    kind: "automatic",
    summary: `Marked ${session.dispatchedTaskIds.join(", ")} deployed`,
    outcome: "Their session was accepted.",
    refs: { sessionId }
  });
}

/** A dispatched session failed: its tasks go back to the queue, counted against the escalation limit. */
export function onSessionFailed(sessionId: string): void {
  const session = getSessionById(sessionId);
  // A plan the app closed is not a failure, and its tasks were requeued when it closed. One still pointing at it
  // (the app stopped in between) goes back without counting.
  const closed = Boolean(session?.closedReason);
  if (!session?.dispatchedTaskIds?.length || (closed && !sessionTasks(session).length)) {
    return;
  }
  // The session page shows the failure as a "Failure:" line in the plan.
  const limit = noteUsageLimit(session.plan.split("\n").filter((line) => line.startsWith("Failure:")).pop());
  for (const taskId of session.dispatchedTaskIds) {
    const task = getImprovementTask(taskId);
    if (task?.dispatchSessionId === sessionId && task.status === "testing") {
      const uncounted = Boolean(limit) || closed;
      const attempts = (task.dispatchAttempts ?? 0) + (uncounted ? 0 : 1);
      patchImprovementTask(taskId, {
        status: "queued",
        dispatchSessionId: undefined,
        dispatchAttempts: attempts,
        ...(uncounted ? {} : longerHold(taskId, new Date(Date.now() + backoffMs(attempts)).toISOString(), "failure"))
      });
      if (!uncounted) {
        recordFailure("task", taskId);
      }
    }
  }
  recordAutopilotEvent({
    projectId: session.projectId,
    ruleId: "escalation",
    kind: "blocked",
    summary: `Session ${sessionId} ${closed ? "was closed" : "failed"}; its tasks went back to the queue`,
    outcome: closed ? "A closed plan does not count against the retry limit." : limit ? "The Claude usage limit was reached, so this does not count against the retry limit." : "Counted against the retry limit.",
    refs: { sessionId }
  });
}

/**
 * A dispatched plan was rejected: the session is closed (an open one would keep holding its predicted areas) and its
 * tasks go back to the queue, held for a while. Not a failure: nothing counts against retries and no reflection runs.
 */
export function releaseRejectedSession(sessionId: string, actorUserId: string, now: Date = new Date(), holdMs: number = REJECTION_HOLD_MS): boolean {
  const reason = "Its plan was rejected.";
  const session = getSessionById(sessionId);
  if (!session?.dispatchedTaskIds?.length || session.status === "executing" || session.status === "completed" || session.status === "failed") {
    return false;
  }
  const holdUntil = new Date(now.getTime() + holdMs).toISOString();
  const taskIds = session.dispatchedTaskIds;
  closeUnstartedPlan(session, reason, () => {
    for (const taskId of taskIds) {
      if (getImprovementTask(taskId)?.dispatchSessionId === sessionId) {
        patchImprovementTask(taskId, { status: "queued", dispatchSessionId: undefined, ...longerHold(taskId, holdUntil, "rejected_plan") });
      }
    }
  });
  recordAutopilotEvent({
    projectId: session.projectId,
    actor: actorUserId,
    ruleId: "plan_approval",
    kind: "recorded",
    summary: `Closed ${sessionId}; its tasks went back to the queue`,
    outcome: `${reason} The app does not plan them again before ${holdUntil.slice(0, 16).replace("T", " ")} UTC.`,
    refs: { sessionId }
  });
  logger.info("rejected plan released its session", { projectId: session.projectId, sessionId, userId: actorUserId });
  return true;
}

/**
 * Continues a dispatch a person approved: the task_dispatch gate is skipped, the plan gate still applies, and the budget is
 * checked unless going over it was allowed. `tryAgain`: the answer was to "Work keeps failing"; only that one clears the
 * count of failures, so approving a repeated start cannot keep work from reaching the limit. A task that changed since
 * the question was raised is not started on the answer: it goes back to the gates of a pass.
 */
export async function dispatchApprovedTasks(taskIds: string[], deps: DispatchDeps = {}, approval: StartAnswer & { tryAgain?: boolean } = {}): Promise<DispatchResult> {
  const unblock = (task: ImprovementTask) => {
    if (changedSinceAsked(task, approval)) {
      if (task.dispatchState === "blocked") patchImprovementTask(task.id, { dispatchState: undefined });
      return;
    }
    patchImprovementTask(task.id, {
      dispatchState: undefined,
      holdUntil: undefined,
      holdReason: undefined,
      startApproval: approvalOf(task, approval),
      ...(approval.tryAgain ? { dispatchAttempts: 0 } : {})
    });
    if (approval.tryAgain) clearFailures("task", task.id);
  };
  const first = taskIds.map((id) => getImprovementTask(id)).find((task) => task?.status === "queued");
  const projectId = first ? improvementTaskProjectId(first) : undefined;
  if (!projectId) {
    return { status: "idle", reason: "the tasks are no longer queued" };
  }
  // A pass looks at no blocked task, so the answer unblocks it now. Any other hold stays, and the approval waits with
  // the tasks.
  const keepQueued = (ids: readonly string[]) => {
    for (const id of ids) {
      const task = getImprovementTask(id);
      if (task?.status !== "queued" || task.dispatchSessionId || task.dispatchState === "declined" || task.dispatchState === "planning") continue;
      if (task.dispatchState === "blocked") unblock(task);
      else patchImprovementTask(id, { startApproval: approvalOf(task, approval) });
    }
  };
  // New work is paused, or new tasks are on hold: the dispatcher takes the tasks up when that ends.
  if (isDispatchPaused(projectId)) {
    keepQueued(taskIds);
    return { status: "waiting", reason: "new work is paused for this project; the tasks stay queued", code: "paused" };
  }
  if (areNewTasksHeld(projectId)) {
    keepQueued(taskIds);
    return { status: "waiting", ...startIsHeldBack(projectId, [])! };
  }
  // The tasks are chosen and marked under the lock; the planning, which takes minutes, runs after it is let go.
  const chosen = await withProjectLock(projectId, async (): Promise<DispatchResult | BatchBeingPlanned> => {
    // A mark a restart left would swallow the answer: clear those first. A task a batch is planning already is left to
    // it, before anything else looks at it.
    clearStalePlanningMarks(projectId);
    const open = taskIds.filter((id) => getImprovementTask(id)?.dispatchState !== "planning");
    // A record task whose line is in the change log, or cannot be checked there, is not run without asking.
    const recorded = checkRecordTasks(projectId, deps.gitMode, open);
    // Read again under the lock: a pass that was running may have taken them.
    const tasks = open
      .filter((id) => !recorded.held.includes(id))
      .map((id) => getImprovementTask(id))
      .filter((task): task is ImprovementTask => task?.status === "queued" && !task.dispatchSessionId && !task.suspectedFixedByTaskId && task.dispatchState !== "planning");
    if (!tasks.length) {
      if (recorded.decisionIds.length) {
        return { status: "asked", decisionIds: recorded.decisionIds, code: "decision_pending" } satisfies DispatchResult;
      }
      if (recorded.held.length) {
        return { status: "waiting", reason: "the change log already has its line, or it could not be checked", code: "held" } satisfies DispatchResult;
      }
      return { status: "idle", reason: "the tasks are no longer queued" } satisfies DispatchResult;
    }
    // A slice whose turn has not come keeps the answer and waits; the other tasks go ahead.
    const slices = tasks.map((task) => ({ id: task.id, reason: waitsForEarlierSlice(task) })).filter((slice) => slice.reason);
    keepQueued(slices.map((slice) => slice.id));
    const next = tasks.filter((task) => !slices.some((slice) => slice.id === task.id));
    if (!next.length) return { status: "waiting", ...startIsHeldBack(projectId, tasks)! } satisfies DispatchResult;
    for (const task of next) unblock(task);
    const fresh = next.filter((task) => !changedSinceAsked(task, approval)).map((task) => getImprovementTask(task.id)!);
    if (!fresh.length) {
      return { status: "waiting", reason: "the work changed after the question was asked, so the answer was not used", code: "held" } satisfies DispatchResult;
    }
    // Planned without the lock, approved work takes a planning slot like a pass's batch (planOutsideLock), so a pass
    // meanwhile cannot plan past the session limit. A person's approval may still go over it: the slot is counted, not
    // required.
    return planOutsideLock(projectId, fresh, batchAreas(fresh), (onSessionCreated) => launchBatch(projectId, fresh, deps, { onSessionCreated }));
  });
  return "done" in chosen ? chosen.done : chosen;
}

/** Remembers that a person allowed going over the budget for these tasks, so a failed first start does not ask again. */
export function allowOverBudget(taskIds: string[], now: Date = new Date()): void {
  for (const id of taskIds) {
    const task = getImprovementTask(id);
    // Never on work already under way: the mark would outlive it and let a later run go over budget unasked.
    if (task?.status !== "queued" || task.dispatchSessionId || (task && isBeingPlanned(task, improvementTaskProjectId(task) ?? ""))) continue;
    patchImprovementTask(id, { spendApprovedAt: now.toISOString(), holdUntil: undefined, holdReason: undefined });
  }
}

/** "Not now" on a budget question: the tasks stay queued until the window that is over its limit starts again. */
export function holdTasksForBudget(projectId: string, taskIds: string[], now: Date = new Date()): string {
  const { rules } = loadPolicy(projectId);
  const monthly = projectSpend(projectId, now).monthUsd + estimateSessionCostUsd(projectId, now) > rules.spend.monthlyUsd;
  const until = new Date(
    monthly ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) : Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  ).toISOString();
  for (const id of taskIds) {
    patchImprovementTask(id, { ...longerHold(id, until, "spend"), startApproval: undefined });
    recordFailure("spend_hold", id);
  }
  return until;
}

export function declineTasks(taskIds: string[]): void {
  for (const id of taskIds) {
    patchImprovementTask(id, { dispatchState: "declined", startApproval: undefined });
  }
}

/** The batches of a project being planned outside the dispatch lock, read by the Dashboard: their plan is being written, reviewed or revised. */
export function listBatchesBeingPlanned(projectId: string): Array<{ title: string; taskIds: string[]; sessionCreated: boolean }> {
  return [...batchesBeingPlanned].filter((batch) => batch.projectId === projectId).map(({ title, taskIds, sessionCreated }) => ({ title, taskIds: [...taskIds], sessionCreated }));
}
