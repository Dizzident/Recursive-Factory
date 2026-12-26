import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { runGit, type GitRuntimeMode } from "@/lib/git-runtime";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { createAttentionItem, createImprovementTaskFromPlaybook, getImprovementTask, getProjectMaxParallelSessions, getSessionById, improvementTaskProjectId, listImprovementTasks, mergeAskBeforeStart, patchImprovementTask } from "@/lib/mock-db";
import { askForRisk } from "@/lib/playbooks/output";
import { sharedCheckoutPath } from "@/lib/session-workspace";
import type { ImprovementTask, IntegrationState, Session } from "@/lib/types";

/**
 * Design first (docs/decisions/0043-design-first.md). A task marked design first is not built in one go: its session writes a
 * decision record that ends in a list of slices, and changes no code. That session is reviewed like any finished work, so
 * Security and the Quality Manager review the design once, when it is accepted. Once the record is merged into
 * rf/integration, each slice becomes its own queued task that names the record, and the builders plan and build the
 * slices one by one. Nothing here skips or changes a review: each slice's plan and work are reviewed as usual, and a
 * design marked to ask a person hands both marks to every slice (`sliceMarks`).
 */

const logger = getLogger("autonomy.design-first");

export const DESIGN_FIRST_LABEL = "design-first";
export const SLICES_HEADING = "## Slices";
export const MAX_SLICES = 8;
const MAX_SLICE_TITLE = 160;
const MAX_SLICE_BODY = 6000;
const GIT_TIMEOUT_MS = 30_000;
/** A decision record a design may be read from: a numbered markdown file directly in docs/decisions. */
const RECORD_PATH = /^docs\/decisions\/\d{4}-[a-z0-9][a-z0-9-]*\.md$/;

export function isDesignFirst(task: Pick<ImprovementTask, "designFirst" | "labels" | "design">): boolean {
  // A slice of a design is built, never designed again.
  return !task.design && (Boolean(task.designFirst) || Boolean(task.labels?.includes(DESIGN_FIRST_LABEL)));
}

/** What a design-first task's session is asked to do, appended to its part of the brief. */
export function designBriefLines(): string[] {
  return [
    "",
    "This task is DESIGN FIRST. In this session write the design only; change no code, tests or scripts. Work as the Architect would:",
    "1. Write one new decision record in docs/decisions/ with the next free number, in the format of docs/decisions/README.md, and add it to that index. State the context, the design, and the alternatives you rejected and why.",
    `2. End the record with a section headed exactly "${SLICES_HEADING}". Under it put one heading per slice, "### Slice N: <title>", in build order (at most ${MAX_SLICES}). Under each, say what the slice changes, the files it changes (at most 15), and its tests. Each slice must build and pass its tests on top of the slices before it.`,
    "3. Change docs/architecture/flows.md or another owner's document only where the design changes what it describes.",
    "When this work is finished, the owners review the design once. Once it is merged, each slice becomes its own task automatically."
  ];
}

/** What a slice task's session is told about the design it builds part of. */
export function sliceBriefLines(design: NonNullable<ImprovementTask["design"]>): string[] {
  return [
    "",
    `This is slice ${design.slice} ("${design.title}") of the design in ${design.record}, from ${design.fromTaskId}. Read the record first and build only this slice, as the design describes it. Earlier slices are merged.`,
    "The owners reviewed and accepted this design when it was merged. Plan reviewers: check that the plan follows the design and is sound; a problem that blocks it still goes back as usual."
  ];
}

export interface ParsedSlice {
  number: number;
  title: string;
  body: string;
  /** The whole title and text, set when either was cut: the check for risky wording reads what the task does not hold. */
  uncut?: string;
}

/** The slices of a design record, in order, or [] when it has no "## Slices" section with "### Slice N: title" headings. */
export function parseSlices(markdown: string): ParsedSlice[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.trim() === SLICES_HEADING);
  if (start < 0) return [];
  const slices: ParsedSlice[] = [];
  let current: { title: string; body: string[] } | undefined;
  const close = () => {
    if (!current) return;
    const body = current.body.join("\n").trim();
    const cut = current.title.length > MAX_SLICE_TITLE || body.length > MAX_SLICE_BODY;
    if (current.title && body) {
      slices.push({
        number: slices.length + 1,
        title: current.title.slice(0, MAX_SLICE_TITLE),
        body: body.slice(0, MAX_SLICE_BODY),
        ...(cut ? { uncut: `${current.title}\n${body}` } : {})
      });
    }
    current = undefined;
  };
  // The code block the line is in: a `# comment` in one does not end the section, a slice heading always counts.
  let fence: string | undefined;
  for (const line of lines.slice(start + 1)) {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (mark && !fence) fence = mark[1];
    else if (mark && fence && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = undefined;
    if (!fence && /^#{1,2} /.test(line)) break;
    const heading = /^### Slice \d+\s*[:.\-–—]\s*(.+)$/i.exec(line.trim());
    if (heading) {
      close();
      fence = undefined;
      current = { title: heading[1].trim(), body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  close();
  return slices;
}

export interface DesignRecordFile {
  path: string;
  content: string;
}

export type ReadDesignRecords = (input: { projectId: string; mergedCommit: string; mode?: GitRuntimeMode; cwd?: string }) => DesignRecordFile[] | undefined;

/**
 * The decision records a merge added, read from the merge commit in the shared checkout's object store (never from a
 * worktree file). The merge commit is the one the integration step reviewed and tested; its first parent is rf/integration
 * before the merge. Undefined when git cannot read them.
 */
export const readAddedDesignRecords: ReadDesignRecords = ({ projectId, mergedCommit, mode, cwd }) => {
  if (!/^[0-9a-f]{40}$/.test(mergedCommit)) return undefined;
  const git = (args: string[]) => runGit({ projectId, cwd: cwd ?? sharedCheckoutPath(projectId), args: ["--no-replace-objects", ...args], timeoutMs: GIT_TIMEOUT_MS, mode });
  const added = git(["diff-tree", "-r", "--no-renames", "--name-only", "--diff-filter=A", `${mergedCommit}^1`, mergedCommit, "--", "docs/decisions/"]);
  if (!added.ok) return undefined;
  const files: DesignRecordFile[] = [];
  for (const path of added.value.stdout.split("\n").map((line) => line.trim()).filter((line) => RECORD_PATH.test(line))) {
    const blob = git(["cat-file", "blob", `${mergedCommit}:${path}`]);
    if (!blob.ok) return undefined;
    files.push({ path, content: blob.value.stdout });
  }
  return files;
};

/** The record of a design: one with slices, preferring one that names the task. */
function chooseRecord(files: DesignRecordFile[], taskId: string): { file: DesignRecordFile; slices: ParsedSlice[] } | undefined {
  const withSlices = files.map((file) => ({ file, slices: parseSlices(file.content) })).filter((entry) => entry.slices.length);
  return withSlices.find((entry) => new RegExp(`\\b${taskId}\\b`).test(entry.file.content)) ?? withSlices[0];
}

/**
 * The marks a slice starts with. A person's yes to a marked design may have covered only writing it, so both marks go to
 * every slice whole; words in the slice that name a risk add to them, as for other tasks the app makes itself.
 * `text` is the slice's full wording, also what the task's limits cut off.
 */
function sliceMarks(design: ImprovementTask, text: string): Pick<ImprovementTask, "askBeforeStart" | "askPlanApproval"> {
  const { askBeforeStart, askPlanApproval } = design;
  const carried = [askBeforeStart?.reason, ...(askPlanApproval?.reasons ?? []), ...(askPlanApproval?.concerns ?? [])];
  return { askBeforeStart: mergeAskBeforeStart(askBeforeStart, askForRisk([text, ...carried].filter(Boolean).join("\n"))), askPlanApproval };
}

const SENT_BACK = new Set<string | undefined>(["conflict", "checks_failed", "changes_requested"] satisfies Array<IntegrationState["status"]>);

/**
 * Whether accepted work may still be merged. Work without a state was never queued. Work that was sent back is queued
 * again when it is accepted, but not once the project runs one session at a time. Escalated work has its own question.
 */
function mergeMayCome(session: Session): boolean {
  const state = session.integrationState;
  return state !== undefined && !(SENT_BACK.has(state.status) && getProjectMaxParallelSessions(session.projectId) <= 1);
}

/**
 * An accepted design that no merge will come for: its slices would never be made and nobody would know. A person is told once (`designSlices` is set last, and a repeat of the item is folded into the open one).
 * The app does not make the tasks itself: they would be planned against code without the design's record.
 */
function reportUnmergedDesign(task: ImprovementTask, session: Session): void {
  const projectId = session.projectId;
  const why =
    getProjectMaxParallelSessions(projectId) > 1
      ? "The app did not merge its branch"
      : "This project runs one session at a time, and then the app does not merge accepted work";
  const ask = task.askBeforeStart || task.askPlanApproval ? " This design was marked so that a person is always asked: check with a person before you start each of them." : "";
  createAttentionItem({
    projectId,
    severity: "warning",
    title: `Design accepted, but no build tasks were made: ${task.description}`,
    detail: `The design for "${task.description}" was accepted. ${why}, so the tasks that would build it were not created.`,
    recommendation: `Open the session and merge its branch into the main branch. Then start a new session for each slice listed at the end of the design record, in that order, each one after the slice before it is merged.${ask}`,
    link: `/projects/${projectId}/sessions/${session.id}`
  });
  patchImprovementTask(task.id, { designSlices: { taskIds: [], problem: "The design was accepted, but the app did not merge it.", at: new Date().toISOString() } });
  recordAutopilotEvent({ projectId, ruleId: "task_dispatch", kind: "automatic", summary: `No slices from the design for ${task.id}`, outcome: `${why}. An inbox item says what to do.`, refs: { sessionId: session.id } });
}

/**
 * Turns merged designs into slice tasks. For each design-first task whose session's work was accepted and merged, reads the
 * records the merge added and queues one task per slice (at most MAX_SLICES, first ones first). Safe to run on every
 * dispatcher pass: a task is handled once (`designSlices`), and each slice task has a review key, so a retry after a
 * crash creates nothing twice. An accepted design that will not be merged is reported instead. Returns the ids of the
 * tasks created.
 */
export function createDesignSlices(projectId: string, options: { read?: ReadDesignRecords; mode?: GitRuntimeMode } = {}): string[] {
  const read = options.read ?? readAddedDesignRecords;
  const created: string[] = [];
  const pending = listImprovementTasks("deployed").filter((task) => task.projectId === projectId && isDesignFirst(task) && !task.designSlices && task.dispatchSessionId);
  for (const task of pending) {
    const session = getSessionById(task.dispatchSessionId!);
    const merged = session?.integrationState?.status === "merged" ? session.integrationState.mergedCommit : undefined;
    if (!merged) {
      if (session?.status === "completed" && !mergeMayCome(session)) reportUnmergedDesign(task, session);
      continue;
    }
    let files: DesignRecordFile[] | undefined;
    try {
      files = read({ projectId, mergedCommit: merged, mode: options.mode });
    } catch (error) {
      logger.error("reading a merged design failed", { projectId, sessionId: session!.id, taskId: task.id, error: serializeError(error) });
      continue;
    }
    if (!files) {
      logger.warn("a merged design could not be read; will retry", { projectId, sessionId: session!.id, taskId: task.id });
      continue;
    }
    const chosen = chooseRecord(files, task.id);
    const at = new Date().toISOString();
    if (!chosen) {
      const problem = files.length
        ? `The decision records it added (${files.map((file) => file.path).join(", ")}) have no "${SLICES_HEADING}" section with "### Slice N: <title>" headings.`
        : "Its merge added no decision record in docs/decisions.";
      patchImprovementTask(task.id, { designSlices: { taskIds: [], problem, at } });
      createAttentionItem({
        projectId,
        severity: "warning",
        title: `Design for ${task.id} was merged without slices`,
        detail: `${task.id} ("${task.description}") was built design first in ${session!.id}. ${problem} No slice tasks were created.`,
        recommendation: "Add the slices to the record in a follow-up task, or queue the build as ordinary tasks."
      });
      recordAutopilotEvent({ projectId, ruleId: "task_dispatch", kind: "automatic", summary: `No slices from the design for ${task.id}`, outcome: problem, refs: { sessionId: session!.id } });
      continue;
    }
    const taskIds: string[] = [];
    for (const slice of chosen.slices.slice(0, MAX_SLICES)) {
      const title = `${task.description} (slice ${slice.number}: ${slice.title})`;
      const detail = `Slice ${slice.number} of the design in ${chosen.file.path}, written for ${task.id} and merged from ${session!.id}.`;
      const marks = sliceMarks(task, [title, detail, slice.uncut ?? slice.body].join("\n"));
      const made = createImprovementTaskFromPlaybook({
        projectId,
        sourceSessionId: session!.id,
        title: title.slice(0, 300),
        detail,
        recommendation: slice.body,
        ownerPlaybookId: task.ownerApproved ? task.ownerPlaybookId : undefined,
        labels: [...new Set([...(task.labels ?? []).filter((label) => label !== DESIGN_FIRST_LABEL), "design-slice"])],
        // Later slices rank just below earlier ones, so they are planned in build order.
        priority: (task.priority ?? 50) - (slice.number - 1) / 100,
        triageKept: true,
        planAlone: true,
        reviewKey: `design:${task.id}:${slice.number}`,
        design: { record: chosen.file.path, fromTaskId: task.id, slice: slice.number, title: slice.title },
        ...marks
      });
      if (!made) continue;
      taskIds.push(made.id);
      // Made by an earlier pass that stopped before the design was marked as handled: the marks are added to it.
      if (JSON.stringify([made.askBeforeStart, made.askPlanApproval]) !== JSON.stringify([marks.askBeforeStart, marks.askPlanApproval])) patchImprovementTask(made.id, marks);
    }
    patchImprovementTask(task.id, { designSlices: { taskIds, record: chosen.file.path, at } });
    created.push(...taskIds);
    recordAutopilotEvent({
      projectId,
      ruleId: "task_dispatch",
      kind: "automatic",
      summary: `Queued ${taskIds.length} slice task${taskIds.length === 1 ? "" : "s"} from the design for ${task.id}`,
      outcome: `${chosen.file.path}: ${taskIds.join(", ")}${chosen.slices.length > MAX_SLICES ? ` (only the first ${MAX_SLICES} of ${chosen.slices.length} slices)` : ""}.`,
      refs: { sessionId: session!.id }
    });
    logger.info("design slices queued", { projectId, sessionId: session!.id, taskId: task.id, record: chosen.file.path, sliceTaskIds: taskIds });
  }
  return created;
}

/**
 * Whether the work of a slice is merged, or a person marked the task deployed without a session. A project that runs one
 * session at a time has no integration branch, so accepted work counts there.
 */
function sliceIsMerged(slice: ImprovementTask): boolean {
  if (!slice.dispatchSessionId) return slice.status === "deployed";
  const session = getSessionById(slice.dispatchSessionId);
  if (session?.integrationState) return session.integrationState.status === "merged";
  return session?.status === "completed" && getProjectMaxParallelSessions(session.projectId) <= 1;
}

/**
 * Why a slice cannot start yet: each slice is built on the ones before it, so all of them must be merged. "deployed" is
 * not enough, because a task has that status once its work is accepted. A slice whose earlier slice was rejected, or has
 * no task, keeps waiting: only a person can say whether it still makes sense. Undefined for a first slice and any other task.
 */
export function waitsForEarlierSlice(task: ImprovementTask): string | undefined {
  const { design } = task;
  if (!design || design.slice <= 1) return undefined;
  const projectId = improvementTaskProjectId(task);
  const slices = listImprovementTasks("all").filter((other) => other.design?.fromTaskId === design.fromTaskId && improvementTaskProjectId(other) === projectId);
  for (let number = 1; number < design.slice; number += 1) {
    const earlier = slices.filter((other) => other.design!.slice === number);
    if (earlier.length && earlier.every(sliceIsMerged)) continue;
    const which = earlier.length ? ` (${earlier.map((other) => other.id).join(", ")})` : ", which has no task";
    return `Waiting for slice ${number} of the same design${which}: a slice starts only after the slices before it are merged.`;
  }
  return undefined;
}

/** For a task page or status: the design a slice belongs to, or the slices a design produced. */
export function designSummary(taskId: string): string | undefined {
  const task = getImprovementTask(taskId);
  if (!task) return undefined;
  if (task.design) return `Slice ${task.design.slice} of ${task.design.record} (from ${task.design.fromTaskId})`;
  if (task.designSlices?.problem) return `No build tasks from this design: ${task.designSlices.problem}`;
  if (task.designSlices) return `Design ${task.designSlices.record} queued ${task.designSlices.taskIds.join(", ")}`;
  return isDesignFirst(task) ? "Design first" : undefined;
}
