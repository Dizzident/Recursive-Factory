/**
 * The only things the Team Manager can do, a closed list. Each checks that a person accepted it (gates.ts), re-reads
 * the record it acts on, checks the caps and, where it starts agent work, the pause, the usage limit and the budget.
 * None answers a decision, approves a plan, accepts work, clears a stop, deletes or pushes.
 */
import { mayAttemptHostWork } from "@/lib/agent-host/backoff";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { isHeld, onSessionFailed, taskPriority } from "@/lib/autonomy/dispatcher";
import { checkEscalation, checkSpend, estimateSessionCostUsd, recordFailure } from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { findInterruptedSessions, isRestarting, restartSession } from "@/lib/autonomy/recovery";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { hasHostOwnedRuntimeForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { emitDispatchEvent } from "@/lib/dispatch/events";
import { withProjectLock } from "@/lib/dispatch/lock";
import { NEW_TASKS_HELD_REASON, areNewTasksHeld, isDispatchPaused } from "@/lib/dispatch/pause";
import { usageLimitedUntil } from "@/lib/dispatch/usage-limit";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  createImprovementTaskFromPlaybook,
  getImprovementTask,
  getProjectById,
  getSessionById,
  hasProjectAccess,
  improvementTaskProjectId,
  listPlaybookRunsForProject,
  listSessionsForProject,
  listUsers,
  patchImprovementTask
} from "@/lib/mock-db";
import { releaseSlot, reserveSlot, sessionCapacity } from "@/lib/parallel/capacity";
import { queuePlanJob } from "@/lib/plan-job";
import { askForRisk } from "@/lib/playbooks/output";
import { oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";
import { decisionAbout, IDLE_MS } from "@/lib/team-manager/detect";
import type { FindingKind } from "@/lib/team-manager/detect";
import type { TeamManagerGates, GateLetter } from "@/lib/team-manager/gates";
import { recurrence } from "@/lib/team-manager/store";
import type { TeamManagerState } from "@/lib/team-manager/store";
import type { Playbook, Session } from "@/lib/types";

const logger = getLogger("team-manager");

export const TEAM_OPERATIONS = ["resume", "retry_plan", "nudge", "requeue", "queue_fix", "propose_policy", "set_priority"] as const;
export type TeamOperation = (typeof TEAM_OPERATIONS)[number];

export const OPERATION_GATES: Readonly<Record<TeamOperation, GateLetter>> = {
  resume: "A",
  retry_plan: "A",
  requeue: "A",
  queue_fix: "B",
  propose_policy: "C",
  set_priority: "D",
  nudge: "F"
};

/** At most this many of each operation in one run. */
export const RUN_CAPS: Readonly<Record<TeamOperation, number>> = { resume: 2, retry_plan: 2, nudge: 2, requeue: 2, queue_fix: 1, propose_policy: 1, set_priority: 3 };
/** At most this many times on one target, over all runs. */
export const TARGET_CAPS: Readonly<Record<TeamOperation, number>> = { resume: 2, retry_plan: 1, nudge: 2, requeue: 1, queue_fix: 1, propose_policy: 1, set_priority: 1 };
/** A kind of problem must have touched this many different targets before it counts as systemic. */
export const FIX_RECURRENCE = 2;
export const POLICY_RECURRENCE = 3;
/** Priorities above this are a workflow's (an incident fix): the Team Manager neither sets nor changes them. */
export const MAX_SET_PRIORITY = 80;

/** Fixed wording: nothing from any record or model goes into the message. */
export const NUDGE_MESSAGE =
  "The Team Manager noticed that this session has been idle for a while. Run `git status`, check the current branch and `git log`, then continue the approved plan. " +
  "Do not redo committed work. If you are blocked or need a person's decision, say so plainly and stop.";

export type OperationRequest =
  | { operation: "resume" | "nudge"; targetId: string }
  | { operation: "retry_plan" | "requeue"; targetId: string }
  | { operation: "queue_fix"; targetId: FindingKind; title: string; detail: string; recommendation: string; evidence: string[] }
  | { operation: "propose_policy"; targetId: FindingKind; area: "security" | "architecture"; title: string; detail: string }
  | { operation: "set_priority"; targetId: string; priority: number; reason: string };

export type OperationResult = { ok: true; summary: string } | { ok: false; reason: string };

export interface OperationDeps {
  start?: typeof startAgentInBackground;
}

export interface OperationContext {
  projectId: string;
  runId: string;
  playbook: Pick<Playbook, "id">;
  gates: TeamManagerGates;
  state: TeamManagerState;
  /** Stores the state; called before an action, so a crash cannot repeat it. */
  save: () => void;
  /** Operations done in this run, by kind. */
  done: Partial<Record<TeamOperation, number>>;
  now: Date;
  requestId?: string;
  deps?: OperationDeps;
}

const refuse = (reason: string): OperationResult => ({ ok: false, reason });

function attemptKey(request: OperationRequest, ctx: OperationContext): string {
  const base = `${request.operation}:${request.targetId}`;
  // A priority may be looked at again another day.
  return request.operation === "set_priority" ? `${base}:${ctx.now.toISOString().slice(0, 10)}` : base;
}

/** Counts the attempt and stores it, before anything is done. */
function claim(request: OperationRequest, ctx: OperationContext): void {
  const key = attemptKey(request, ctx);
  ctx.state.attempts[key] = (ctx.state.attempts[key] ?? 0) + 1;
  ctx.done[request.operation] = (ctx.done[request.operation] ?? 0) + 1;
  ctx.save();
}

/** For operations that start agent work. */
function mayStartWork(ctx: OperationContext): string | undefined {
  if (isDispatchPaused(ctx.projectId)) return "New work is paused for this project.";
  if (usageLimitedUntil(ctx.now)) return "The Claude usage limit is reached.";
  const started = (["resume", "retry_plan", "requeue", "nudge"] as const).reduce((sum, operation) => sum + (ctx.done[operation] ?? 0), 0);
  // Work under way has not booked its cost yet.
  const running = listSessionsForProject(ctx.projectId).filter((session) => session.status === "executing" && session.agentTurn?.state === "working" && hasRuntime(session.id)).length;
  const spend = checkSpend(loadPolicy(ctx.projectId).rules, ctx.projectId, estimateSessionCostUsd(ctx.projectId, ctx.now) * (running + started + 1), ctx.now);
  return spend.outcome === "ask" ? spend.reason : undefined;
}

const hasAccess = (userId: string, projectId: string) => Boolean(listUsers().find((user) => user.id === userId)?.active) && hasProjectAccess(userId, projectId);

const hasRuntime = (sessionId: string) => hasLiveRuntimeForAppSession(sessionId) || hasHostOwnedRuntimeForAppSession(sessionId);

function ownSession(sessionId: string, ctx: OperationContext): Session | undefined {
  const session = getSessionById(sessionId);
  return session && session.projectId === ctx.projectId && getProjectById(ctx.projectId) ? session : undefined;
}

async function resume(request: OperationRequest, ctx: OperationContext): Promise<OperationResult> {
  const session = ownSession(request.targetId, ctx);
  if (!session || session.status !== "executing") return refuse("The session is not executing any more.");
  if (!hasAccess(session.userId, ctx.projectId)) return refuse("Its owner no longer has access to the project.");
  if (decisionAbout(ctx.projectId, { sessionId: session.id })) return refuse("A decision about it waits for a person.");
  // The same checks as automatic recovery, so one session is not resumed twice.
  if (!mayAttemptHostWork(ctx.now.getTime())) return refuse("The agent host is unreachable.");
  if (checkEscalation(loadPolicy(ctx.projectId).rules, "resume", session.id).outcome === "ask") return refuse("It was resumed too often without finishing a turn; a person decides.");
  const blocked = mayStartWork(ctx);
  if (blocked) return refuse(blocked);
  if (isRestarting(session.id) || !findInterruptedSessions(ctx.now).some((entry) => entry.id === session.id)) return refuse("It is not interrupted any more.");
  claim(request, ctx);
  // Nothing is awaited between the check above and restartSession marking the session as restarting.
  const started = await restartSession(session, { overBudget: false, start: ctx.deps?.start });
  if (!started.ok && started.hostUnreachable) return refuse("The agent host is unreachable.");
  if (!started.ok && started.hostOutdated) return refuse(started.reason);
  recordFailure("resume", session.id);
  return started.ok ? { ok: true, summary: `Resumed interrupted session ${session.id}` } : refuse(`It could not be resumed: ${started.reason}`);
}

async function nudge(request: OperationRequest, ctx: OperationContext): Promise<OperationResult> {
  const session = ownSession(request.targetId, ctx);
  const turn = session?.agentTurn;
  if (!session || session.status !== "executing" || turn?.state !== "idle" || !turn.endedAt) return refuse("The agent is not idle any more.");
  if (ctx.now.getTime() - Date.parse(turn.endedAt) < IDLE_MS) return refuse("The agent has not been idle long enough.");
  // A conversation a person runs may simply be waiting for that person.
  if (!session.dispatchedTaskIds?.length) return refuse("Only sessions the autopilot started are nudged.");
  if (!hasAccess(session.userId, ctx.projectId)) return refuse("Its owner no longer has access to the project.");
  if (decisionAbout(ctx.projectId, { sessionId: session.id })) return refuse("A decision about it waits for a person.");
  if (["queued", "merging", "awaiting_review", "escalated"].includes(session.integrationState?.status ?? "")) return refuse("Its work is being integrated or waits for a person.");
  const reviewing = listPlaybookRunsForProject(ctx.projectId).some((run) => run.owner?.sessionId === session.id && (run.status === "queued" || run.status === "running"));
  if (reviewing) return refuse("An owner is reviewing its work.");
  if (!hasRuntime(session.id)) return refuse("No agent process runs for it.");
  if (!mayAttemptHostWork(ctx.now.getTime())) return refuse("The agent host is unreachable.");
  const blocked = mayStartWork(ctx);
  if (blocked) return refuse(blocked);
  // An idle agent holds no slot, so putting it back to work needs a free one.
  if (sessionCapacity(ctx.projectId, session.id).available === 0) return refuse("No session slot is free.");
  claim(request, ctx);
  // Held while the start is in progress, with nothing awaited since the check, so no second start takes the same slot.
  reserveSlot(session.id);
  let started;
  try {
    started = await (ctx.deps?.start ?? startAgentInBackground)({ sessionId: session.id, message: NUDGE_MESSAGE, requestId: ctx.requestId });
  } finally {
    releaseSlot(session.id);
  }
  return started.ok ? { ok: true, summary: `Nudged idle session ${session.id}` } : refuse(`The nudge did not reach it: ${started.reason}`);
}

function retryPlan(request: OperationRequest, ctx: OperationContext): OperationResult {
  // For a session's plan and a task's alike.
  if (areNewTasksHeld(ctx.projectId)) return refuse(NEW_TASKS_HELD_REASON);
  const session = ownSession(request.targetId, ctx);
  if (session) {
    const job = session.planJob;
    if (job?.state !== "failed" || session.status !== "refining") return refuse("Its plan has not failed.");
    if (job.stoppedAtCap) return refuse("Its plan reached the limit of one plan; a person decides.");
    if (!hasAccess(job.requesterId, ctx.projectId)) return refuse("The person who asked for the plan no longer has access to the project.");
    if (decisionAbout(ctx.projectId, { sessionId: session.id })) return refuse("A decision about it waits for a person.");
    const blocked = mayStartWork(ctx);
    if (blocked) return refuse(blocked);
    claim(request, ctx);
    const queued = queuePlanJob({ sessionId: session.id, requesterId: job.requesterId, refinement: job.refinement, requestId: ctx.requestId ?? ctx.runId });
    return queued === "queued" ? { ok: true, summary: `Proposed the failed plan of ${session.id} again` } : refuse("A plan is already being made.");
  }
  const task = getImprovementTask(request.targetId);
  if (!task || improvementTaskProjectId(task) !== ctx.projectId) return refuse("The task is not in this project.");
  if (task.status !== "queued" || task.dispatchState || task.dispatchSessionId || task.holdReason !== "failure" || !isHeld(task, ctx.now)) return refuse("The task is not held after a failed plan.");
  if (checkEscalation(loadPolicy(ctx.projectId).rules, "task", task.id).outcome === "ask") return refuse("It failed too often; a person decides.");
  if (decisionAbout(ctx.projectId, { taskId: task.id })) return refuse("A decision about it waits for a person.");
  const blocked = mayStartWork(ctx);
  if (blocked) return refuse(blocked);
  claim(request, ctx);
  // Only the hold is released: the new plan still passes plan approval, owner review and the hard stops.
  patchImprovementTask(task.id, { holdUntil: undefined, holdReason: undefined });
  emitDispatchEvent(ctx.projectId, "tasks_queued");
  return { ok: true, summary: `Released the hold on ${task.id} so it is planned once more` };
}

function requeue(request: OperationRequest, ctx: OperationContext): OperationResult {
  const task = getImprovementTask(request.targetId);
  if (!task || improvementTaskProjectId(task) !== ctx.projectId) return refuse("The task is not in this project.");
  const sessionId = task.dispatchSessionId;
  if (!sessionId || task.dispatchState || (task.status !== "testing" && task.status !== "queued")) return refuse("The task has not lost a session.");
  const session = getSessionById(sessionId);
  if (session && session.status !== "failed") return refuse("Its session still exists.");
  if (checkEscalation(loadPolicy(ctx.projectId).rules, "task", task.id).outcome === "ask") return refuse("It failed too often; a person decides.");
  if (decisionAbout(ctx.projectId, { taskId: task.id, sessionId })) return refuse("A decision about it waits for a person.");
  const blocked = mayStartWork(ctx);
  if (blocked) return refuse(blocked);
  claim(request, ctx);
  if (session && task.status === "testing") {
    onSessionFailed(sessionId);
  } else {
    patchImprovementTask(task.id, { status: "queued", dispatchSessionId: undefined, dispatchAttempts: (task.dispatchAttempts ?? 0) + 1 });
    recordFailure("task", task.id);
    emitDispatchEvent(ctx.projectId, "tasks_queued");
  }
  return { ok: true, summary: `Put ${task.id} back in the queue` };
}

function queueFix(request: Extract<OperationRequest, { operation: "queue_fix" }>, ctx: OperationContext): OperationResult {
  if (recurrence(ctx.state, request.targetId) < FIX_RECURRENCE) return refuse("One case is not a systemic cause.");
  if (!request.evidence.length) return refuse("A fix task needs evidence.");
  const title = `Team Manager fix: ${oneLine(redactText(request.title), 140)}`;
  const detail = truncateAtSentence(redactText(`${request.detail}\n\nEvidence:\n${request.evidence.map((line) => `- ${line}`).join("\n")}`), 4000);
  const recommendation = truncateAtSentence(redactText(request.recommendation), 2000);
  claim(request, ctx);
  const task = createImprovementTaskFromPlaybook({
    projectId: ctx.projectId,
    runId: ctx.runId,
    title,
    detail,
    recommendation,
    ownerPlaybookId: ctx.playbook.id,
    labels: ["team-manager"],
    askBeforeStart: askForRisk(`${title}\n${detail}\n${recommendation}`)
  });
  return task ? { ok: true, summary: `Queued fix task ${task.id}` } : refuse("An open task with that title exists.");
}

function proposePolicy(request: Extract<OperationRequest, { operation: "propose_policy" }>, ctx: OperationContext): OperationResult {
  if (recurrence(ctx.state, request.targetId) < POLICY_RECURRENCE) return refuse("The problem has not recurred often enough.");
  if (ctx.state.policy.some((entry) => entry.kind === request.targetId)) return refuse("A proposal for this kind of problem is already on record.");
  const owner = request.area === "security" ? "Security" : "Architect";
  const title = `Policy proposal (${owner}): ${oneLine(redactText(request.title), 140)}`;
  claim(request, ctx);
  // Not owner-approved, and a person is asked before anyone works on it: a proposal changes no policy.
  const task = createImprovementTaskFromPlaybook({
    projectId: ctx.projectId,
    runId: ctx.runId,
    title,
    detail: truncateAtSentence(redactText(request.detail), 4000),
    recommendation: `${owner} decides whether a policy or rule should change.`,
    labels: ["team-manager", request.area, "policy-proposal"],
    askBeforeStart: { reason: "A policy or rule change proposed by the Team Manager: a person decides.", categories: ["policy_change"] }
  });
  if (!task) return refuse("An open task with that title exists.");
  ctx.state.policy.push({ kind: request.targetId, area: request.area, title, taskId: task.id, createdAt: ctx.now.toISOString() });
  ctx.save();
  return { ok: true, summary: `Recorded policy proposal ${task.id} for ${owner}` };
}

function setPriority(request: Extract<OperationRequest, { operation: "set_priority" }>, ctx: OperationContext): OperationResult {
  const task = getImprovementTask(request.targetId);
  if (!task || improvementTaskProjectId(task) !== ctx.projectId) return refuse("The task is not in this project.");
  if (task.status !== "queued" || task.dispatchState || task.dispatchSessionId) return refuse("The task is not waiting in the queue.");
  if (decisionAbout(ctx.projectId, { taskId: task.id })) return refuse("A decision about it waits for a person.");
  const next = request.priority;
  if (!Number.isInteger(next) || next < 0 || next > MAX_SET_PRIORITY) return refuse(`A priority is a whole number from 0 to ${MAX_SET_PRIORITY}.`);
  const current = taskPriority(task);
  if (current > MAX_SET_PRIORITY) return refuse("An urgent task keeps its priority.");
  if (current === next) return refuse("It already has that priority.");
  const minimum = loadPolicy(ctx.projectId).rules.taskDispatch[task.type].minPriority;
  // Raising a task over the line would start work by itself; lowering it under the line would stop it from starting.
  if (current < minimum !== next < minimum) return refuse("That would change whether it starts without a person.");
  claim(request, ctx);
  patchImprovementTask(task.id, { priority: next });
  return { ok: true, summary: `Changed the priority of ${task.id} from ${current} to ${next} (${oneLine(redactText(request.reason), 160)})` };
}

async function perform(request: OperationRequest, ctx: OperationContext): Promise<OperationResult> {
  switch (request.operation) {
    case "resume":
      return resume(request, ctx);
    case "nudge":
      return nudge(request, ctx);
    case "retry_plan":
      return withProjectLock(ctx.projectId, async () => retryPlan(request, ctx));
    case "requeue":
      return withProjectLock(ctx.projectId, async () => requeue(request, ctx));
    case "queue_fix":
      return queueFix(request, ctx);
    case "propose_policy":
      return proposePolicy(request, ctx);
    case "set_priority":
      return withProjectLock(ctx.projectId, async () => setPriority(request, ctx));
  }
}

/** The one way an operation runs. Anything outside the list is refused and logged. */
export async function runOperation(request: OperationRequest, ctx: OperationContext): Promise<OperationResult> {
  const context = { requestId: ctx.requestId, projectId: ctx.projectId, runId: ctx.runId, operation: String(request.operation), targetId: request.targetId };
  const refused = (reason: string) => {
    logger.warn("team manager operation refused", { ...context, reason });
    return refuse(reason);
  };
  if (!(TEAM_OPERATIONS as readonly string[]).includes(request.operation)) return refused("Not a Team Manager operation.");
  if (ctx.gates[OPERATION_GATES[request.operation]] !== true) return refused("A person has not accepted this operation.");
  if (ctx.state.unreadable) return refused("The stored record of earlier attempts cannot be read.");
  if ((ctx.done[request.operation] ?? 0) >= RUN_CAPS[request.operation]) return refused("The limit for one run is reached.");
  if ((ctx.state.attempts[attemptKey(request, ctx)] ?? 0) >= TARGET_CAPS[request.operation]) return refused("Already tried as often as allowed.");
  try {
    const result = await perform(request, ctx);
    if (!result.ok) return refused(result.reason);
    ctx.state.actions.push({ at: ctx.now.toISOString(), operation: request.operation, targetId: request.targetId, summary: result.summary });
    ctx.save();
    recordAutopilotEvent({
      projectId: ctx.projectId,
      ruleId: "team_manager",
      kind: "automatic",
      summary: result.summary,
      outcome: "Done by the Team Manager.",
      refs: { runId: ctx.runId, targetId: request.targetId }
    });
    logger.info("team manager operation done", context);
    return result;
  } catch (error) {
    logger.error("team manager operation failed", { ...context, error: serializeError(error) });
    return refuse("The operation failed.");
  }
}
