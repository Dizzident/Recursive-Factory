import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision } from "@/lib/autonomy/decisions";
import { checkSpend, clearFailures, estimateSessionCostUsd, failureCount, recordFailure } from "@/lib/autonomy/guards";
import { assessPlanRisk, decidePlanApproval, decideTaskDispatch, detectHardStops } from "@/lib/autonomy/policy";
import { autopilotActorUserId, listAutopilotProjectIds, loadPolicy } from "@/lib/autonomy/policy-store";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import type { OneShotRunner } from "@/lib/claude/session-plan";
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
  setSessionPlan
} from "@/lib/mock-db";
import { TEMPLATE_AGENT_ID, TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import type { ImprovementTask, Project, Session } from "@/lib/types";

const logger = getLogger("autonomy.dispatcher");

export const MAX_BATCH_SIZE = 3;
const DEFAULT_PRIORITY = 50;
const SESSION_TASK_TYPES: ReadonlySet<ImprovementTask["type"]> = new Set(["application_update", "scaffolding_update"]);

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
  tasks: ImprovementTask[];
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
      batch = { type: task.type, area, tasks: [] };
      groups.set(key, batch);
      batches.push(batch);
    }
    batch.tasks.push(task);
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

/** Another session of the project is working in the shared checkout, or one is already waiting for its turn. */
export function projectIsBusy(projectId: string, exceptSessionId?: string): boolean {
  return listSessionsForProject(projectId).some(
    (session) => session.id !== exceptSessionId && (session.status === "executing" || (session.status === "approved" && session.autoStart))
  );
}

export interface DispatchDeps {
  planRunner?: OneShotRunner;
  startAgent?: typeof startAgentInBackground;
}

/**
 * Starts an approved session now, or queues it when another session of the project is executing (sessions share the
 * project's checkout, so only one executes at a time). Returns what happened.
 */
export async function startOrQueueSession(sessionId: string, deps: DispatchDeps = {}): Promise<"started" | "waiting" | "failed"> {
  const session = getSessionById(sessionId);
  if (!session) {
    return "failed";
  }
  if (projectIsBusy(session.projectId, sessionId)) {
    patchSession(sessionId, { autoStart: true });
    return "waiting";
  }
  patchSession(sessionId, { autoStart: false });
  const result = await (deps.startAgent ?? startAgentInBackground)({ sessionId });
  if (!result.ok) {
    patchSession(sessionId, { autoStart: true });
    logger.warn("could not start an approved session", { projectId: session.projectId, sessionId, reason: result.reason });
    return "failed";
  }
  return "started";
}

/** Starts approved sessions that were waiting for the project's checkout to be free. */
export async function startWaitingSessions(deps: DispatchDeps = {}): Promise<string[]> {
  const started: string[] = [];
  for (const projectId of listAutopilotProjectIds()) {
    const waiting = listSessionsForProject(projectId)
      .filter((session) => session.status === "approved" && session.autoStart)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (waiting && !projectIsBusy(projectId, waiting.id) && (await startOrQueueSession(waiting.id, deps)) === "started") {
      started.push(waiting.id);
      recordAutopilotEvent({
        projectId,
        ruleId: "task_dispatch",
        kind: "automatic",
        summary: `Started the waiting session ${waiting.id}`,
        outcome: "The project's checkout was free.",
        refs: { sessionId: waiting.id }
      });
    }
  }
  return started;
}

export type DispatchResult =
  | { status: "idle"; reason: string }
  | { status: "waiting"; reason: string }
  | { status: "asked"; decisionIds: string[] }
  | { status: "dispatched"; sessionId: string; taskIds: string[]; plan: "approved" | "asked" | "waiting" }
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
  const planResult = await generateSessionPlan(
    { projectId, projectName: project.name, prompt: brief, refinement: "", agent: getAgentById(agentId) },
    deps.planRunner
  );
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
  patchSession(session.id, { type: "improvement", dispatchedTaskIds: taskIds });
  for (const task of tasks) {
    patchImprovementTask(task.id, { status: "testing", dispatchSessionId: session.id });
  }

  const risk = assessPlanRisk(
    { newRepositories: planResult.plan.newRepositories.length, filesToModify: planResult.plan.filesToModify, text: `${planResult.planText}\n${brief}` },
    policy.rules.risk
  );
  const gate = decidePlanApproval(policy.rules, risk, { hardStops: detectHardStops(planResult.planText) });
  const link = `/projects/${projectId}/sessions/${session.id}`;
  if (gate.outcome === "ask") {
    requestDecision({
      projectId,
      dedupeKey: `plan:${session.id}`,
      title: `Approve a plan: ${titleOfBatch(tasks)}`,
      question: "The app prepared a plan for these improvements. Should it go ahead?",
      context: `${gate.reason}\n\nPlan:\n${planResult.planText}\n\nApproving starts the work in the background. Rejecting puts the tasks back in the queue.`,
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
    outcome: started === "started" ? "Agent started in the background." : "Approved; waiting for the project's checkout to be free.",
    refs: { sessionId: session.id, taskIds: taskIds.join(",") }
  });
  return { status: "dispatched", sessionId: session.id, taskIds, plan: started === "started" ? "approved" : "waiting" };
}

function queuedTasksFor(projectId: string): ImprovementTask[] {
  return listImprovementTasks("queued").filter(
    (task) => SESSION_TASK_TYPES.has(task.type) && improvementTaskProjectId(task) === projectId && !task.dispatchState && !task.dispatchSessionId
  );
}

/** One dispatcher pass for a project. Only one session per project at a time; the rest wait for the next pass. */
export async function dispatchProject(projectId: string, deps: DispatchDeps = {}): Promise<DispatchResult> {
  const policy = loadPolicy(projectId);
  const queued = queuedTasksFor(projectId);
  if (!queued.length) {
    return { status: "idle", reason: "no queued tasks" };
  }
  if (projectIsBusy(projectId)) {
    return { status: "waiting", reason: "another session is working in this project" };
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
    const gate = decideTaskDispatch(policy.rules, { type: task.type, priority: taskPriority(task) });
    (gate.outcome === "auto" ? ready : asked).push(task);
  }

  if (ready.length) {
    const batch = groupTasks(ready)[0];
    const spend = checkSpend(policy.rules, projectId, estimateSessionCostUsd(projectId));
    if (spend.outcome === "ask") {
      const ids = batch.tasks.map((task) => task.id);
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
      return { status: "asked", decisionIds: [...decisionIds, item.id] };
    }
    const result = await launchBatch(projectId, batch.tasks, deps);
    if (result.status === "failed") {
      logger.warn("dispatch failed", { projectId, taskIds: result.taskIds, reason: result.reason });
    }
    return result;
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
