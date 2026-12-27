/**
 * How much of a project's dispatched work may be about the factory's own process: its instructions, its documents and
 * the code that decides when a person is asked. Without a limit that was 65% of all tasks (2026-12-25). The dispatcher
 * applies the share only while other work can start now, so a project does not stand idle for it.
 */
import { GATE_CODE_FILES } from "@/lib/autonomy/policy";
import { CI_ROOT_NOTE } from "@/lib/ci-watch/root-note";
import { CI_WATCH_SOURCE, getImprovementTask, listSessionsForProject } from "@/lib/mock-db";
import { OWNER_TASK_LABELS } from "@/lib/playbooks/owner-templates";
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
/** A path in a folder of the repository, or one of the top folder's product files. A bare name of another file is no path. */
const NAMED_FILE = /(?<![\w./-])(?:(?:lib|app|components|tests|docs|scripts|screens|public|\.github)\/[\w\-.()[\]/]*\.[a-z]{1,4}|(?:AGENTS|CLAUDE|IMPLEMENTATION_PLAN|CURRENT_STATUS)\.md|(?:docker-compose[\w.-]*\.ya?ml|Dockerfile|package(?:-lock)?\.json|tsconfig[\w.-]*\.json|[a-z]+\.config\.[cm]?[jt]s|instrumentation\.ts|\.(?:dockerignore|gitignore|env\.example)))(?![\w/-])/g;

const isProcessFile = (path: string) => PROCESS_DOCUMENTS.test(path) || GATE_CODE_FILES.includes(path);

type Judged = Pick<ImprovementTask, "type" | "labels" | "description" | "proposedChange"> & Partial<Pick<ImprovementTask, "sourceSessionId">>;

/**
 * Whether a task is about the process. Where it came from decides first: an urgent fix, a fix of the CI watch and a
 * finding of the Security owner never are, whatever files they name, so none of them waits. A document update is (the
 * Security owner's too), and so is what the Team Manager files. For any other task, it is when every file its text names
 * is a document or gate code, test files aside. A task that names no file is not.
 */
export function isProcessTask(task: Judged): boolean {
  if (task.labels?.includes("urgent") || task.sourceSessionId === CI_WATCH_SOURCE || task.labels?.includes("ci-watch")) return false;
  if (task.type !== "application_update" || task.labels?.some((label) => PROCESS_LABELS.has(label))) return true;
  if (task.labels?.includes(OWNER_TASK_LABELS["security-owner"])) return false;
  const text = `${task.description}\n${task.proposedChange}`.replaceAll(CI_ROOT_NOTE, "");
  const named = [...new Set(text.match(NAMED_FILE) ?? [])].filter((path) => !path.startsWith("tests/"));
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
