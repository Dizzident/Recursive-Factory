import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision } from "@/lib/autonomy/decisions";
import { checkSpend, clearFailures, estimateSessionCostUsd, failureCount, recordFailure } from "@/lib/autonomy/guards";
import { describeOwnerDecisions, reviewPlanWithOwners } from "@/lib/playbooks/owner-review";
import type { OwnerRunDeps } from "@/lib/playbooks/owner-run";
import { assessPlanRisk, decidePlanApproval, decideTaskDispatch, detectHardStops } from "@/lib/autonomy/policy";
import { autopilotActorUserId, listAutopilotProjectIds, loadPolicy } from "@/lib/autonomy/policy-store";
import { mayAttemptHostWork } from "@/lib/agent-host/backoff";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { runInPlanLane } from "@/lib/claude/background-jobs";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import type { OneShotRunner, SessionPlanResult } from "@/lib/claude/session-plan";
import { firstOverlap, predictAreas } from "@/lib/dispatch/areas";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  createSession,
  getAgentById,
  getImprovementTask,
  getPlaybookProposal,
  getProjectById,
  getSessionById,
  improvementTaskProjectId,
  listAgents,
  listImprovementTasks,
  listSessionsForProject,
  patchImprovementTask,
  patchSession,
  readMetadataValue,
  setSessionPlan,
  writeMetadataValue
} from "@/lib/mock-db";
import { describeCapacityShortfall, planningSlots, releaseSlot, reserveSlot, runningSessions, sessionCapacity, inFlightSessions } from "@/lib/parallel/capacity";
import { TEMPLATE_AGENT_ID, TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import type { ImprovementTask, Project, Session } from "@/lib/types";

const logger = getLogger("autonomy.dispatcher");

export const MAX_BATCH_SIZE = 3;
const DEFAULT_PRIORITY = 50;
const SESSION_TASK_TYPES: ReadonlySet<ImprovementTask["type"]> = new Set(["application_update", "scaffolding_update", "documentation_update"]);

/** Task priority 0-100: a playbook proposal carries its grade; other tasks have no grade and rank in the middle. */
export function taskPriority(task: ImprovementTask): number {
  const proposal = task.proposalId ? getPlaybookProposal(task.proposalId) : undefined;
  return proposal?.grade.priority ?? DEFAULT_PRIORITY;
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
 * Groups tasks of the same type and area into small batches (at most MAX_BATCH_SIZE), highest priority first, so one
 * session handles related changes together and stays reviewable.
 */
export function groupTasks(tasks: ImprovementTask[], maxBatch: number = MAX_BATCH_SIZE): TaskBatch[] {
  const ranked = [...tasks].sort((a, b) => taskPriority(b) - taskPriority(a) || a.createdAt.localeCompare(b.createdAt));
  const groups = new Map<string, TaskBatch>();
  const batches: TaskBatch[] = [];
  for (const task of ranked) {
    const area = areaOf(task);
    const key = `${task.type}|${area}`;
    let batch = groups.get(key);
    if (!batch || batch.tasks.length >= maxBatch) {
      batch = { type: task.type, area, areas: [], tasks: [] };
      groups.set(key, batch);
      batches.push(batch);
    }
    batch.tasks.push(task);
  }
  for (const batch of batches) {
    batch.areas = batchAreas(batch.tasks);
  }
  return batches;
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
    if (task.reflectionText.trim()) {
      lines.push("", "Why (from the source reflection):", task.reflectionText.trim());
    }
  });
  return lines.join("\n");
}

/** The agent the autopilot uses: the factory's own agent for the factory project, otherwise the first active one. */
export function defaultAgentFor(project: Pick<Project, "id">): string | undefined {
  if (project.id === TEMPLATE_PROJECT_ID && getAgentById(TEMPLATE_AGENT_ID)?.isActive) {
    return TEMPLATE_AGENT_ID;
  }
  return listAgents().find((agent) => agent.isActive && !agent.draft)?.id;
}

/** Parts of the code a session is predicted to touch: what it was recorded with, else its brief and plan. */
export function sessionAreas(session: Session): string[] {
  return session.areas?.length ? session.areas : predictAreas(session.initialPrompt, session.plan);
}

export interface DispatchDeps {
  planRunner?: OneShotRunner;
  startAgent?: typeof startAgentInBackground;
  /** Owner plan review: fakes for the one-shot and collectors. */
  owner?: OwnerRunDeps;
}

/** Why a session cannot start right now: no free slot, or another running session changes the same area. */
export function startBlocker(session: Session): string | undefined {
  const capacity = sessionCapacity(session.projectId, session.id);
  if (capacity.available <= 0) {
    return describeCapacityShortfall(capacity);
  }
  const areas = sessionAreas(session);
  for (const other of runningSessions(session.projectId, session.id)) {
    const overlap = firstOverlap(areas, sessionAreas(other));
    if (overlap) {
      return overlap === "unknown"
        ? `Waiting for ${other.id}: the app cannot tell which parts of the code one of them changes, so they run one after the other.`
        : `Waiting for ${other.id}: both change ${overlap}.`;
    }
  }
  return undefined;
}

/**
 * Starts an approved session now, or queues it when the project's session limit is reached or a running session works
 * on the same area. Returns what happened.
 */
export async function startOrQueueSession(sessionId: string, deps: DispatchDeps = {}): Promise<"started" | "waiting" | "failed"> {
  const session = getSessionById(sessionId);
  if (!session) {
    return "failed";
  }
  const blocker = startBlocker(session);
  if (blocker) {
    patchSession(sessionId, { autoStart: true, waitReason: blocker });
    return "waiting";
  }
  // Hold the slot while the agent starts (worktree, login check): a second start must see it as taken.
  reserveSlot(sessionId);
  try {
    patchSession(sessionId, { autoStart: false, waitReason: undefined });
    const result = await (deps.startAgent ?? startAgentInBackground)({ sessionId });
    if (!result.ok) {
      patchSession(sessionId, { autoStart: true, waitReason: result.reason });
      logger.warn("could not start an approved session", { projectId: session.projectId, sessionId, reason: result.reason });
      return "failed";
    }
    return "started";
  } finally {
    releaseSlot(sessionId);
  }
}

/** Starts approved sessions that were waiting, oldest first, as far as the limits and area separation allow. */
export async function startWaitingSessions(deps: DispatchDeps = {}): Promise<string[]> {
  const started: string[] = [];
  // The agent host was unreachable a moment ago: the sessions stay queued and are tried again after the backoff.
  if (!mayAttemptHostWork()) {
    return started;
  }
  for (const projectId of listAutopilotProjectIds()) {
    const waiting = listSessionsForProject(projectId)
      .filter((session) => session.status === "approved" && session.autoStart)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const session of waiting) {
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
  }
  return started;
}

export interface WaitingBatch {
  taskIds: string[];
  title: string;
  areas: string[];
  reason: string;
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

export type DispatchResult =
  | { status: "idle"; reason: string }
  | { status: "waiting"; reason: string }
  | { status: "asked"; decisionIds: string[] }
  | { status: "dispatched"; sessionId: string; taskIds: string[]; plan: "approved" | "asked" | "waiting"; also?: Array<{ sessionId: string; taskIds: string[]; plan: "approved" | "asked" | "waiting" }> }
  | { status: "failed"; reason: string; taskIds: string[] };

function titleOfBatch(tasks: ImprovementTask[]): string {
  return tasks.length === 1 ? tasks[0].description.slice(0, 80) : `${tasks[0].description.slice(0, 60)} (+${tasks.length - 1} more)`;
}

/**
 * Turns one batch of tasks into a session: brief, plan, plan_approval gate, then start (or wait for the checkout).
 * `approved` skips the task_dispatch and spend gates because a person already approved this batch.
 */
export async function launchBatch(projectId: string, tasks: ImprovementTask[], deps: DispatchDeps = {}): Promise<DispatchResult> {
  const project = getProjectById(projectId);
  const policy = loadPolicy(projectId);
  const actor = autopilotActorUserId(projectId);
  const agentId = project ? defaultAgentFor(project) : undefined;
  const taskIds = tasks.map((task) => task.id);
  if (!project || !actor || !agentId) {
    return { status: "failed", reason: "The project has no user or agent for the autopilot to work as.", taskIds };
  }

  const brief = buildSessionBrief(tasks);
  // Plans run in their own lane of the background job queue, so they never wait behind long playbook runs.
  const planned = await runInPlanLane(`plan:${projectId}:${taskIds.join(",")}`, () =>
    generateSessionPlan({ projectId, projectName: project.name, prompt: brief, refinement: "", agent: getAgentById(agentId) }, deps.planRunner)
  ).catch((error): SessionPlanResult => ({ ok: false, reason: `Plan generation failed: ${error instanceof Error ? error.message : "unexpected error"}`, authUnavailable: false }));
  const planResult: SessionPlanResult = planned ?? { ok: false, reason: "These tasks are already being planned.", authUnavailable: false };
  if (!planResult.ok) {
    for (const task of tasks) {
      patchImprovementTask(task.id, { dispatchAttempts: (task.dispatchAttempts ?? 0) + 1 });
      recordFailure("task", task.id);
    }
    recordAutopilotEvent({
      projectId,
      ruleId: "escalation",
      kind: "blocked",
      summary: `Could not plan work for ${taskIds.join(", ")}`,
      outcome: planResult.reason,
      refs: { taskIds: taskIds.join(",") }
    });
    return { status: "failed", reason: planResult.reason, taskIds };
  }

  const session: Session = createSession({ projectId, userId: actor, agentId, initialPrompt: brief });
  setSessionPlan(session.id, planResult.planText, { summary: planResult.summary, refinement: "" });
  patchSession(session.id, { type: "improvement", dispatchedTaskIds: taskIds, areas: predictAreas(brief, planResult.planText) });
  for (const task of tasks) {
    patchImprovementTask(task.id, { status: "testing", dispatchSessionId: session.id });
  }

  const risk = assessPlanRisk(
    { newRepositories: planResult.plan.newRepositories.length, filesToModify: planResult.plan.filesToModify, text: `${planResult.planText}\n${brief}` },
    policy.rules.risk
  );
  const hardStops = detectHardStops(planResult.planText);
  let gate = decidePlanApproval(policy.rules, risk, { hardStops });
  let ownerNote = "";
  // Owners review a risky plan in their area first. Under Balanced their approval replaces asking the user, unless a hard
  // stop applies: then the user is still asked, with what the owners said. Under "ask every plan" the user decides anyway.
  if (gate.outcome === "ask" && policy.rules.planApproval !== "ask" && (risk.risky || hardStops.length)) {
    const review = await reviewPlanWithOwners({ projectId, sessionId: session.id, planText: planResult.planText, brief, riskReasons: risk.reasons }, deps.owner);
    if (review.status !== "none") {
      ownerNote = describeOwnerDecisions(review.decisions) + (review.status === "needs_user" ? `\n\nOwner recommendation: ${review.recommendation}` : "");
      if (review.status === "approved" && !hardStops.length) {
        gate = { outcome: "auto", ruleId: "plan_approval", reason: "The owners of the affected areas approved this plan, so you were not asked." };
      }
    }
  }
  const documentationOnly = tasks.every((task) => task.type === "documentation_update" && task.ownerApproved);
  if (gate.outcome === "ask" && documentationOnly && !hardStops.length && policy.rules.planApproval !== "ask") {
    gate = { outcome: "auto", ruleId: "plan_approval", reason: "The owner approved this documentation change." };
  }
  const link = `/projects/${projectId}/sessions/${session.id}`;
  if (gate.outcome === "ask") {
    requestDecision({
      projectId,
      dedupeKey: `plan:${session.id}`,
      title: `Approve a plan: ${titleOfBatch(tasks)}`,
      question: "The app prepared a plan for these improvements. Should it go ahead?",
      context: `${gate.reason}${ownerNote}\n\nPlan:\n${planResult.planText}\n\nApproving starts the work in the background. Rejecting puts the tasks back in the queue.`,
      options: [
        { id: "approve", label: "Approve the plan", description: "Start the agent on this plan." },
        { id: "reject", label: "Reject", description: "Do not do this work now; the tasks go back in the queue." }
      ],
      ruleId: gate.ruleId,
      link,
      action: { type: "approve_plan", sessionId: session.id }
    });
    recordAutopilotEvent({
      projectId,
      ruleId: gate.ruleId,
      kind: "automatic",
      summary: `Planned ${titleOfBatch(tasks)}`,
      outcome: "Waiting for the plan to be approved.",
      refs: { sessionId: session.id, taskIds: taskIds.join(",") }
    });
    return { status: "dispatched", sessionId: session.id, taskIds, plan: "asked" };
  }

  const started = await startOrQueueSession(session.id, deps);
  recordAutopilotEvent({
    projectId,
    ruleId: gate.ruleId,
    kind: "automatic",
    summary: `Planned and approved the plan for ${titleOfBatch(tasks)}`,
    outcome: started === "started" ? "Agent started in the background." : `Approved; waiting: ${getSessionById(session.id)?.waitReason ?? "no free session slot"}`,
    refs: { sessionId: session.id, taskIds: taskIds.join(",") }
  });
  return { status: "dispatched", sessionId: session.id, taskIds, plan: started === "started" ? "approved" : "waiting" };
}

function queuedTasksFor(projectId: string): ImprovementTask[] {
  return listImprovementTasks("queued").filter(
    (task) => SESSION_TASK_TYPES.has(task.type) && improvementTaskProjectId(task) === projectId && !task.dispatchState && !task.dispatchSessionId
  );
}

/**
 * One dispatcher pass for a project: starts up to min(project limit, global capacity) sessions at once. Batches are
 * chosen so that no two running batches change the same part of the code; the rest wait, with the reason recorded.
 */
export async function dispatchProject(projectId: string, deps: DispatchDeps = {}): Promise<DispatchResult> {
  const policy = loadPolicy(projectId);
  const queued = queuedTasksFor(projectId);
  if (!queued.length) {
    recordWaitingBatches(projectId, []);
    return { status: "idle", reason: "no queued tasks" };
  }
  const slots = planningSlots(projectId);
  if (slots <= 0) {
    const capacity = sessionCapacity(projectId);
    const reason = inFlightSessions(projectId).length >= capacity.projectLimit ? `this project already has ${capacity.projectLimit} session${capacity.projectLimit === 1 ? "" : "s"} in progress` : describeCapacityShortfall(capacity);
    recordWaitingBatches(
      projectId,
      groupTasks(queued).map((batch) => ({ taskIds: batch.tasks.map((task) => task.id), title: titleOfBatch(batch.tasks), areas: batch.areas, reason: `No free session slot: ${reason}.` }))
    );
    return { status: "waiting", reason: "no free session slot for this project" };
  }

  const max = policy.rules.escalation.maxFailures;
  const decisionIds: string[] = [];
  const ready: ImprovementTask[] = [];
  const asked: ImprovementTask[] = [];
  for (const task of queued) {
    if ((task.dispatchAttempts ?? 0) >= max || failureCount("task", task.id) >= max) {
      patchImprovementTask(task.id, { dispatchState: "blocked" });
      const { item } = requestDecision({
        projectId,
        dedupeKey: `escalate:task:${task.id}`,
        title: `Work keeps failing: ${task.description.slice(0, 80)}`,
        question: "The app tried to start this improvement several times and it failed each time, so it stopped. Try again?",
        context: `Task ${task.id}: ${task.description}\n\nIt failed ${Math.max(task.dispatchAttempts ?? 0, failureCount("task", task.id))} times in a row (your limit is ${max}). Trying again may need Claude to be signed in or the plan to be simpler.`,
        options: [
          { id: "approve", label: "Try again", description: "Put the task back in the queue and reset the failure count." },
          { id: "reject", label: "Drop the task", description: "Do not work on this task." }
        ],
        ruleId: "escalation",
        action: { type: "dispatch_tasks", taskIds: [task.id] }
      });
      decisionIds.push(item.id);
      continue;
    }
    const gate = decideTaskDispatch(policy.rules, { type: task.type, priority: taskPriority(task), ownerApproved: task.ownerApproved }, { hardStops: task.ownerApproved ? detectHardStops(`${task.description}\n${task.proposedChange}`) : undefined });
    (gate.outcome === "auto" ? ready : asked).push(task);
  }

  if (ready.length) {
    // Choose batches in priority order: each must be independent of what is in progress and of the batches already chosen.
    const active = inFlightSessions(projectId).map((session) => ({ id: session.id, areas: sessionAreas(session) }));
    const chosen: TaskBatch[] = [];
    const waiting: WaitingBatch[] = [];
    for (const batch of groupTasks(ready)) {
      const conflict = [...active, ...chosen.map((other) => ({ id: titleOfBatch(other.tasks), areas: other.areas }))]
        .map((other) => ({ other, overlap: firstOverlap(batch.areas, other.areas) }))
        .find((entry) => entry.overlap);
      let reason: string | undefined;
      if (conflict) {
        reason =
          conflict.overlap === "unknown"
            ? `The app cannot tell which parts of the code this or "${conflict.other.id}" changes, so they run one after the other.`
            : `Changes ${conflict.overlap}, like "${conflict.other.id}" which is in progress.`;
      } else if (chosen.length >= slots) {
        reason = `No free session slot (${slots} at a time for this project).`;
      }
      if (reason) {
        waiting.push({ taskIds: batch.tasks.map((task) => task.id), title: titleOfBatch(batch.tasks), areas: batch.areas, reason });
      } else {
        chosen.push(batch);
      }
    }
    recordWaitingBatches(projectId, waiting);
    if (waiting.length) {
      logger.info("batches waiting", { projectId, waiting: waiting.map((entry) => ({ title: entry.title, reason: entry.reason })) });
    }

    // The spend guard looks at every batch cumulatively: the second parallel batch must fit the budget on top of the first.
    const affordable: TaskBatch[] = [];
    let spendAsked: DispatchResult | undefined;
    for (const batch of chosen) {
      const ids = batch.tasks.map((task) => task.id);
      const spend = checkSpend(policy.rules, projectId, estimateSessionCostUsd(projectId) * (affordable.length + 1));
      if (spend.outcome === "ask") {
        const { item } = requestDecision({
          projectId,
          dedupeKey: `spend:${ids.join(",")}:${new Date().toISOString().slice(0, 10)}`,
          title: `Over budget: ${titleOfBatch(batch.tasks)}`,
          question: "Starting this work would go over your Claude budget. Do you want to allow it?",
          context: `${spend.reason}\n\nTasks: ${ids.join(", ")}. Approving lets this one go ahead; your limits stay as they are.`,
          options: [
            { id: "approve", label: "Allow it", description: "Start the work this once." },
            { id: "reject", label: "Not now", description: "Leave the tasks in the queue." }
          ],
          ruleId: spend.ruleId,
          action: { type: "dispatch_tasks", taskIds: ids }
        });
        spendAsked = { status: "asked", decisionIds: [...decisionIds, item.id] };
        break;
      }
      affordable.push(batch);
    }
    // Plan and start the affordable batches side by side: the plan lane and the session limits do the throttling.
    const started = await Promise.all(
      affordable.map((batch) =>
        launchBatch(projectId, batch.tasks, deps).catch((error): DispatchResult => {
          logger.error("launching a batch threw", { projectId, error: serializeError(error) });
          return { status: "failed", reason: "The batch could not be started.", taskIds: batch.tasks.map((task) => task.id) };
        })
      )
    );
    for (const result of started) {
      if (result.status === "failed") {
        logger.warn("dispatch failed", { projectId, taskIds: result.taskIds, reason: result.reason });
      }
    }
    const dispatched = started.filter((result): result is Extract<DispatchResult, { status: "dispatched" }> => result.status === "dispatched");
    if (dispatched.length) {
      return { ...dispatched[0], also: dispatched.slice(1) };
    }
    return started[0] ?? spendAsked ?? { status: "idle", reason: "nothing to dispatch" };
  }

  // Only ask about queued tasks when nothing is open already: one question at a time, not one per task.
  if (asked.length) {
    const batch = groupTasks(asked)[0];
    const ids = batch.tasks.map((task) => task.id);
    const gate = decideTaskDispatch(policy.rules, { type: batch.type, priority: taskPriority(batch.tasks[0]) });
    const { item } = requestDecision({
      projectId,
      dedupeKey: `dispatch:${ids.join(",")}`,
      title: `Start work on queued improvements: ${titleOfBatch(batch.tasks)}`,
      question: "There are queued improvements the app could start working on. Should it?",
      context: `${gate.reason}\n\n${batch.tasks.map((task) => `- ${task.id}: ${task.description}`).join("\n")}\n\nApproving makes a plan and starts the work (a plan approval may follow). Rejecting leaves these tasks alone.`,
      options: [
        { id: "approve", label: "Start the work", description: "Plan these improvements and start a session." },
        { id: "reject", label: "Not these", description: "Never ask about these tasks again." }
      ],
      ruleId: gate.ruleId,
      action: { type: "dispatch_tasks", taskIds: ids }
    });
    decisionIds.push(item.id);
  }
  return decisionIds.length ? { status: "asked", decisionIds } : { status: "idle", reason: "nothing to dispatch" };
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
        const result = await dispatchProject(projectId, deps);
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
  if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
    void startWaitingSessions().then(() => runDispatcherOnce()).catch((error) => logger.error("dispatch after acceptance failed", { error: serializeError(error) }));
  }
}

/** A dispatched session failed: its tasks go back to the queue, counted against the escalation limit. */
export function onSessionFailed(sessionId: string): void {
  const session = getSessionById(sessionId);
  if (!session?.dispatchedTaskIds?.length) {
    return;
  }
  for (const taskId of session.dispatchedTaskIds) {
    const task = getImprovementTask(taskId);
    if (task?.dispatchSessionId === sessionId && task.status === "testing") {
      patchImprovementTask(taskId, { status: "queued", dispatchSessionId: undefined, dispatchAttempts: (task.dispatchAttempts ?? 0) + 1 });
      recordFailure("task", taskId);
    }
  }
  recordAutopilotEvent({
    projectId: session.projectId,
    ruleId: "escalation",
    kind: "blocked",
    summary: `Session ${sessionId} failed; its tasks went back to the queue`,
    outcome: "Counted against the retry limit.",
    refs: { sessionId }
  });
}

/** Continues a dispatch a person approved: the task_dispatch and spend gates are skipped, the plan gate still applies. */
export async function dispatchApprovedTasks(taskIds: string[], deps: DispatchDeps = {}): Promise<DispatchResult> {
  const tasks = taskIds.map((id) => getImprovementTask(id)).filter((task): task is ImprovementTask => Boolean(task) && task?.status === "queued");
  const projectId = tasks[0] ? improvementTaskProjectId(tasks[0]) : undefined;
  if (!tasks.length || !projectId) {
    return { status: "idle", reason: "the tasks are no longer queued" };
  }
  for (const task of tasks) {
    patchImprovementTask(task.id, { dispatchState: undefined, dispatchAttempts: 0 });
    clearFailures("task", task.id);
  }
  return launchBatch(projectId, tasks, deps);
}

export function declineTasks(taskIds: string[]): void {
  for (const id of taskIds) {
    patchImprovementTask(id, { dispatchState: "declined" });
  }
}
