/**
 * How much of a project's dispatched work may be about the factory's own process: its instructions, its documents and
 * the code that decides when a person is asked. Without a limit that was 65% of all tasks (2026-12-25). The dispatcher
 * applies the share only while other work can start now, so a project does not stand idle for it.
 */
import { GATE_CODE_FILES } from "@/lib/autonomy/policy";
import { getImprovementTask, listSessionsForProject } from "@/lib/mock-db";
import type { ImprovementTask } from "@/lib/types";

export const DEFAULT_PROCESS_SHARE_PERCENT = 25;
/** The share is of the tasks dispatched in this long, counted back from now. */
export const PROCESS_SHARE_WINDOW_MS = 24 * 60 * 60_000;

/** RF_PROCESS_TASK_PERCENT: a whole number from 0 to 100 (100 switches the limit off); anything else is the default. */
export function processSharePercent(env: NodeJS.ProcessEnv = process.env): number {
  const text = env.RF_PROCESS_TASK_PERCENT?.trim() ?? "";
  return /^\d{1,3}$/.test(text) && Number(text) <= 100 ? Number(text) : DEFAULT_PROCESS_SHARE_PERCENT;
}

const PROCESS_LABELS = new Set(["team-manager", "policy-proposal"]);
const PROCESS_DOCUMENTS = /^(?:docs\/|(?:AGENTS|CLAUDE|IMPLEMENTATION_PLAN|CURRENT_STATUS)\.md$)/;
const NAMED_FILE = /(?<![\w./-])(?:(?:lib|app|components|tests|docs|scripts|screens|public)\/[\w\-.()[\]/]*\.[a-z]{1,4}|(?:AGENTS|CLAUDE|IMPLEMENTATION_PLAN|CURRENT_STATUS)\.md)\b/g;

const isProcessFile = (path: string) => PROCESS_DOCUMENTS.test(path) || GATE_CODE_FILES.includes(path);

/**
 * Whether a task is about the process: by its type or label, or because every file its text names, test files aside, is
 * a document or gate code. A task that names no file is not. An urgent fix never is, so an incident does not wait.
 */
export function isProcessTask(task: Pick<ImprovementTask, "type" | "labels" | "description" | "proposedChange">): boolean {
  if (task.labels?.includes("urgent")) return false;
  if (task.type !== "application_update" || task.labels?.some((label) => PROCESS_LABELS.has(label))) return true;
  const named = [...new Set(`${task.description}\n${task.proposedChange}`.match(NAMED_FILE) ?? [])].filter((path) => !path.startsWith("tests/"));
  return named.length > 0 && named.every(isProcessFile);
}

/**
 * Which of the process tasks, given in order, may start now. A task that was dispatched twice counts once, and process
 * tasks still being planned (`planning`) count as dispatched while other work counts only once its session exists, so
 * the share is never above the limit at a start.
 */
export function admitProcessTasks<T extends Pick<ImprovementTask, "id">>(projectId: string, wanted: readonly T[], planning: readonly ImprovementTask[], now: Date = new Date()): T[] {
  const percent = processSharePercent();
  if (percent >= 100) return [...wanted];
  const since = new Date(now.getTime() - PROCESS_SHARE_WINDOW_MS).toISOString();
  const all = new Set<string>();
  const process = new Set<string>();
  for (const session of listSessionsForProject(projectId)) {
    if (session.createdAt < since) continue;
    for (const id of session.dispatchedTaskIds ?? []) {
      all.add(id);
      const task = getImprovementTask(id);
      if (task && isProcessTask(task)) process.add(id);
    }
  }
  const count = (id: string) => {
    all.add(id);
    process.add(id);
  };
  for (const task of planning) if (isProcessTask(task)) count(task.id);
  const admitted: T[] = [];
  for (const task of wanted) {
    const processAfter = process.size + (process.has(task.id) ? 0 : 1);
    const allAfter = all.size + (all.has(task.id) ? 0 : 1);
    if (processAfter * 100 > percent * allAfter) continue;
    count(task.id);
    admitted.push(task);
  }
  return admitted;
}
