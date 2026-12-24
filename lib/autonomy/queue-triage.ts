/**
 * Triage of a project's improvement queue, run before dispatch. Duplicates are merged into the oldest task (reversible
 * with Requeue). A task that a deployed one probably already fixed is flagged and a person decides whether to close it.
 * Matching is by words and named files, without a model call, so reworded duplicates that name no file slip through.
 */
import { join } from "node:path";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision } from "@/lib/autonomy/decisions";
import { descriptionOverlap, DUPLICATE_OVERLAP } from "@/lib/autonomy/task-similarity";
import { resolveGitMode, runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { getLogger } from "@/lib/logging/logger";
import {
  findDecisionByKey,
  getSessionById,
  getSystemSettings,
  improvementTaskProjectId,
  listImprovementTasks,
  patchImprovementTask,
  updateImprovementTaskStatus
} from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import type { ImprovementTask } from "@/lib/types";

const logger = getLogger("autonomy.queue-triage");

/** A lower word overlap counts when both tasks also name the same file. */
const SHARED_FILE_OVERLAP = 0.5;
/** For a task no session raised: fixes this long before it was created may not have been known to whoever raised it. */
const PLAYBOOK_WINDOW_MS = 7 * 24 * 60 * 60_000;
const FILE_PATTERN = /\b(?:lib|app|components|tests|docs|scripts)\/[\w\-.()[\]/]*\.(?:tsx?|mjs|md|json|css|ya?ml|sh)\b/g;
const COMMIT = /^[0-9a-f]{7,64}$/;
/** Words that turn a change around: "cache the tokens" and "do not cache the tokens" share every other word. */
const REVERSING = /\b(?:not|no|never|without|stop|remove|delete|disable|drop|revert)\b/i;

export interface TriageDeps {
  gitMode?: GitRuntimeMode;
  /** Whether `commit` is contained in `base`; undefined when git cannot say. */
  isAncestor?: (projectId: string, commit: string, base: string) => boolean | undefined;
}

export interface TriageResult {
  merged: Array<{ taskId: string; intoTaskId: string }>;
  suspected: Array<{ taskId: string; fixedByTaskId: string }>;
}

function namedFiles(task: ImprovementTask): Set<string> {
  return new Set(`${task.description}\n${task.proposedChange}`.match(FILE_PATTERN) ?? []);
}

/**
 * The same problem: nearly the same words, or fairly similar words about a file both name. File names are left out of the
 * second comparison: "Fix one in lib/x.ts" and "Fix two in lib/x.ts" share a file, not a problem.
 */
export function sameProblem(a: ImprovementTask, b: ImprovementTask): boolean {
  if (REVERSING.test(a.description) !== REVERSING.test(b.description)) return false;
  if (descriptionOverlap(a.description, b.description) >= DUPLICATE_OVERLAP) return true;
  const words = (task: ImprovementTask) => task.description.replace(FILE_PATTERN, " ");
  if (descriptionOverlap(words(a), words(b)) < SHARED_FILE_OVERLAP) return false;
  const files = namedFiles(b);
  return [...namedFiles(a)].some((file) => files.has(file));
}

/**
 * Approval and security labels change who may run a task, priority how soon, and a carried plan question or
 * `planAlone` how it is planned, so tasks that differ in them are never merged.
 */
function sameGate(a: ImprovementTask, b: ImprovementTask): boolean {
  const securityLabels = (task: ImprovementTask) =>
    (task.labels ?? []).map((label) => label.toLowerCase()).filter((label) => label.includes("security")).sort().join();
  if (Boolean(a.askBeforeStart) !== Boolean(b.askBeforeStart)) return false;
  // A split part keeps its carried question and stays on its own: a merge would lose both.
  if (JSON.stringify(a.askPlanApproval ?? null) !== JSON.stringify(b.askPlanApproval ?? null)) return false;
  if (Boolean(a.planAlone) !== Boolean(b.planAlone)) return false;
  return Boolean(a.ownerApproved) === Boolean(b.ownerApproved) && securityLabels(a) === securityLabels(b) && a.priority === b.priority;
}

/** A documentation task carries its own document change, which a merge would lose; a playbook update its own proposal. */
function mergeable(task: ImprovementTask): boolean {
  return task.type !== "playbook_update" && task.type !== "documentation_update";
}

/**
 * Still going to be worked on: waiting for dispatch, being planned, or in a session. Nothing is merged into any other
 * task. A task being planned ("planning", lib/autonomy/dispatcher.ts) is still a survivor a later duplicate merges into.
 */
function workable(task: ImprovementTask): boolean {
  if ((task.dispatchState && task.dispatchState !== "planning") || task.suspectedFixedByTaskId) return false;
  return (task.status === "queued" && !task.dispatchSessionId) || (task.status === "testing" && Boolean(task.dispatchSessionId));
}

/** Waiting in the queue with nothing decided or started about it. */
function untouched(task: ImprovementTask): boolean {
  return task.status === "queued" && !task.dispatchSessionId && !task.dispatchState && task.type !== "playbook_update";
}

function idNumber(task: ImprovementTask): number {
  return Number(task.id.replace(/\D/g, "")) || 0;
}

function projectTasks(projectId: string): ImprovementTask[] {
  return listImprovementTasks("all")
    .filter((task) => improvementTaskProjectId(task) === projectId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || idNumber(a) - idNumber(b));
}

function mergeDuplicates(projectId: string): TriageResult["merged"] {
  const merged: TriageResult["merged"] = [];
  const survivors: ImprovementTask[] = [];
  for (const task of projectTasks(projectId)) {
    if (!mergeable(task)) continue;
    const survivor =
      untouched(task) && !task.triageKept && !task.suspectedFixedByTaskId
        ? survivors.find((older) => older.type === task.type && sameGate(older, task) && sameProblem(older, task))
        : undefined;
    if (!survivor) {
      if (workable(task)) survivors.push(task);
      continue;
    }
    updateImprovementTaskStatus(task.id, "rejected");
    patchImprovementTask(task.id, { mergedIntoTaskId: survivor.id });
    recordAutopilotEvent({
      projectId,
      ruleId: "task_dispatch",
      kind: "automatic",
      summary: `Merged the duplicate task ${task.id} into ${survivor.id}`,
      outcome: "It describes the same problem. Requeue it on the improvement pipeline to keep it separate.",
      refs: { taskIds: `${task.id},${survivor.id}` }
    });
    merged.push({ taskId: task.id, intoTaskId: survivor.id });
  }
  return merged;
}

function defaultIsAncestor(mode: GitRuntimeMode | undefined) {
  return (projectId: string, commit: string, base: string): boolean | undefined => {
    const resolved = resolveGitMode(mode);
    if (resolved === "mock") return undefined;
    const cwd = join(getSystemSettings().sourceCodeRoot, projectId, "repo");
    const result = runGit({ projectId, cwd, args: ["merge-base", "--is-ancestor", commit, base], mode: resolved });
    if (result.ok) return true;
    // 1 means "not an ancestor"; anything else (an unknown commit, no checkout) means git cannot say.
    return result.completed?.status === 1 ? false : undefined;
  };
}

/** Whether the deployed `fix` may have reached the code only after whoever raised `task` looked at it. */
function fixedSince(projectId: string, task: ImprovementTask, fix: ImprovementTask, isAncestor: NonNullable<TriageDeps["isAncestor"]>): boolean {
  const source = getSessionById(task.sourceSessionId);
  // A session's own follow-up to its work has already seen that work.
  if (source && fix.dispatchSessionId === source.id) return false;
  const integration = fix.dispatchSessionId ? getSessionById(fix.dispatchSessionId)?.integrationState : undefined;
  const commit = integration?.mergedCommit;
  if (source?.baseCommit && commit && COMMIT.test(source.baseCommit) && COMMIT.test(commit)) {
    const contained = isAncestor(projectId, commit, source.baseCommit);
    if (contained !== undefined) return !contained;
  }
  const fixedAt = integration?.status === "merged" ? integration.updatedAt : fix.updatedAt;
  return source
    ? fixedAt > source.createdAt
    : Date.parse(fixedAt) >= Date.parse(task.createdAt) - PLAYBOOK_WINDOW_MS;
}

function askToClose(projectId: string, task: ImprovementTask, fix: ImprovementTask): boolean {
  const { item } = requestDecision({
    projectId,
    dedupeKey: `close_task:${task.id}:${fix.id}`,
    title: redactText(`Already fixed? ${task.description}`).slice(0, 120),
    question: "A queued improvement looks like one that was already fixed. Close it?",
    context: redactText(
      `Queued ${task.id}: ${task.description}\nDeployed ${fix.id}: ${fix.description}\n\nClose drops the queued task. Keep leaves it in the queue and does not ask again.`
    ),
    options: [
      { id: "close", label: "Close", description: "It is already fixed: do not work on it." },
      { id: "keep", label: "Keep", description: "It still needs doing." }
    ],
    ruleId: "task_dispatch",
    link: `/improvement-pipeline?taskId=${encodeURIComponent(task.id)}&filter=all`,
    action: { type: "close_task", taskId: task.id, fixedByTaskId: fix.id }
  });
  // An answered or withdrawn question is never asked again, so it must not hold the task.
  return item.status === "open";
}

/** A task stays flagged only while its question is open; otherwise it would never be dispatched again. */
function releaseUnasked(projectId: string): void {
  for (const task of projectTasks(projectId)) {
    const fixId = task.suspectedFixedByTaskId;
    if (fixId && findDecisionByKey(projectId, `close_task:${task.id}:${fixId}`)?.status !== "open") {
      patchImprovementTask(task.id, { suspectedFixedByTaskId: undefined });
    }
  }
}

function flagFixed(projectId: string, isAncestor: NonNullable<TriageDeps["isAncestor"]>): TriageResult["suspected"] {
  const suspected: TriageResult["suspected"] = [];
  const tasks = projectTasks(projectId);
  const deployed = tasks.filter((task) => task.status === "deployed" && task.type !== "playbook_update");
  for (const task of tasks) {
    if (!untouched(task) || task.triageKept || task.suspectedFixedByTaskId) continue;
    for (const fix of deployed) {
      if (!sameProblem(task, fix) || !fixedSince(projectId, task, fix, isAncestor) || !askToClose(projectId, task, fix)) continue;
      patchImprovementTask(task.id, { suspectedFixedByTaskId: fix.id });
      suspected.push({ taskId: task.id, fixedByTaskId: fix.id });
      break;
    }
  }
  return suspected;
}

export function triageQueue(projectId: string, deps: TriageDeps = {}): TriageResult {
  releaseUnasked(projectId);
  // Flag first: a report raised after a fix must not be merged into a task that fix may have solved, and closed with it.
  const suspected = flagFixed(projectId, deps.isAncestor ?? defaultIsAncestor(deps.gitMode));
  const merged = mergeDuplicates(projectId);
  if (merged.length || suspected.length) {
    logger.info("queue triaged", { projectId, merged, suspected });
  }
  return { merged, suspected };
}
