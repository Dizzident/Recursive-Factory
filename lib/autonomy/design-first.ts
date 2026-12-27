import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { DECISION_NAME } from "@/lib/records/indexes";
import { mergeMayCome } from "@/lib/autonomy/slice-order";
import { runGit, type GitRuntimeMode } from "@/lib/git-runtime";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { createAttentionItem, createImprovementTaskFromPlaybook, getImprovementTask, getProjectMaxParallelSessions, getSessionById, listImprovementTasks, mergeAskBeforeStart, patchImprovementTask } from "@/lib/mock-db";
import { askForRisk } from "@/lib/playbooks/output";
import { redactText } from "@/lib/playbooks/text";
import { sharedCheckoutPath } from "@/lib/session-workspace";
import type { ImprovementTask, Session } from "@/lib/types";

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
const MAX_TASK_TITLE = 300;
const GIT_TIMEOUT_MS = 30_000;
/** A decision record a design may be read from: a numbered or session-named markdown file directly in docs/decisions. */
const RECORD_PATH = new RegExp(`^docs/decisions/${DECISION_NAME.source.slice(1)}`);
export const isDesignRecordPath = (path: string) => RECORD_PATH.test(path);

export function isDesignFirst(task: Pick<ImprovementTask, "designFirst" | "labels" | "design">): boolean {
  // A slice of a design is built, never designed again.
  return !task.design && (Boolean(task.designFirst) || Boolean(task.labels?.includes(DESIGN_FIRST_LABEL)));
}

/** What a design-first task's session is asked to do, appended to its part of the brief. */
export function designBriefLines(): string[] {
  return [
    "",
    "This task is DESIGN FIRST. In this session write the design only; change no code, tests or scripts. Work as the Architect would:",
    "1. Write one new decision record in docs/decisions/ named `<your session id>-1-<short-name>.md` (the session id is in your branch `rf/session-<id>`), in the format of docs/decisions/README.md; the app writes the index. State the context, the design, and the alternatives you rejected and why.",
    `2. End the record with a section headed exactly "${SLICES_HEADING}". Under it put one heading per slice, "### Slice N: <title>", in build order (at most ${MAX_SLICES}). Under each, say what the slice changes, the files it changes (at most 15), and its tests. Each slice must build and pass its tests on top of the slices before it.`,
    "3. Change docs/architecture/flows.md or another owner's document only where the design changes what it describes.",
    "When this work is finished, the owners review the design once. Once it is merged, each slice becomes its own task automatically."
  ];
}

/** What a slice task's session is told about the design it builds part of. */
export function sliceBriefLines(design: NonNullable<ImprovementTask["design"]>): string[] {
  const missing = design.goOnWithout ?? [];
  const before = missing.length
    ? `Not merged: ${missing.map((skip) => `slice ${skip.slice} (${skip.why})`).join("; ")}. The answer to a question was to go on without ${missing.length === 1 ? "it" : "them"}: do not assume that code exists, check what is there, and say in the plan what is missing for this slice. The other earlier slices are merged.`
    : "Earlier slices are merged.";
  return [
    "",
    `This is slice ${design.slice} ("${design.title}") of the design in ${design.record}, from ${design.fromTaskId}. Read the record first and build only this slice, as the design describes it. ${before}`,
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
  for (const path of added.value.stdout.split("\n").map((line) => line.trim()).filter(isDesignRecordPath)) {
    const blob = git(["cat-file", "blob", `${mergedCommit}:${path}`]);
    if (!blob.ok) return undefined;
    files.push({ path, content: blob.value.stdout });
  }
  return files;
};

interface SlicedRecord {
  file: DesignRecordFile;
  slices: ParsedSlice[];
}

/** The record of a design: one with slices, preferring one that names the task. `others` have slices too, which are not queued. */
function chooseRecord(files: DesignRecordFile[], taskId: string): (SlicedRecord & { others: SlicedRecord[] }) | undefined {
  const withSlices = files.map((file) => ({ file, slices: parseSlices(file.content) })).filter((entry) => entry.slices.length);
  const chosen = withSlices.find((entry) => new RegExp(`\\b${taskId}\\b`).test(entry.file.content)) ?? withSlices[0];
  return chosen && { ...chosen, others: withSlices.filter((entry) => entry !== chosen) };
}

/** A slice task's title. Only the design's description is shortened, so the slice's number and title always tell the tasks apart. */
function sliceTaskTitle(description: string, slice: ParsedSlice): string {
  const suffix = ` (slice ${slice.number}: ${slice.title})`;
  if (description.length + suffix.length <= MAX_TASK_TITLE) return `${description}${suffix}`;
  const room = MAX_TASK_TITLE - suffix.length - 1;
  // One character more, so that a word ending exactly there is kept.
  const space = description.slice(0, room + 1).search(/\s\S*$/);
  const kept = description.slice(0, space >= room / 2 ? space : room).replace(/[\ud800-\udbff]$/, "");
  return `${kept.trimEnd()}…${suffix}`;
}

/**
 * What a slice task asks for: the slice's text. When the title was shortened, the start of the whole one follows, because
 * later checks (hard stops, the owners' review, which files a task names) read a task's title and proposed change, not its detail.
 */
function sliceRecommendation(body: string, wholeTitle: string, title: string): string {
  if (title === wholeTitle) return body;
  return `${body}\n\nContext, from the title of the whole design (build only this slice):\n${wholeTitle.slice(0, MAX_TASK_TITLE)}`;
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

/** The parts of the notice that differ: reads after "accepted. ", what to do before the slices are started, and what the task page says. */
interface NoSlices {
  why: string;
  first: string;
  problem: string;
}

/**
 * The work counts as merged, but no merge commit is on record: a person stated a merge by hand, or git had nothing to
 * combine. What the design added cannot be told apart then, so the app reads no record and makes no tasks.
 */
const mergeUnknown = (session: Session): NoSlices => ({
  why: `${session.integrationState?.mergedByHand ? "A person stated that it was merged by hand" : "Its work was in the merged code already"}, so the app does not know which merge brought it in and cannot read its slices from there`,
  first: "Open the session and check that the design record is in the merged code.",
  problem: "The design counts as merged, but the app did not merge it itself."
});

function unmerged(session: Session): NoSlices {
  const why =
    getProjectMaxParallelSessions(session.projectId) > 1
      ? "The app did not merge its branch"
      : "This project runs one session at a time, and then the app does not merge accepted work";
  return { why, first: "Open the session and merge its branch into the main branch.", problem: "The design was accepted, but the app did not merge it." };
}

/**
 * An accepted design whose slices the app will not make, and nobody would know. A person is told once (`designSlices` is set last, and a repeat of the item is folded into the open one).
 * The app does not make the tasks itself: they would be planned against code without the design's record.
 */
function reportNoSlices(task: ImprovementTask, session: Session, { why, first, problem }: NoSlices): void {
  const projectId = session.projectId;
  const ask = task.askBeforeStart || task.askPlanApproval ? " This design was marked so that a person is always asked: check with a person before you start each of them." : "";
  createAttentionItem({
    projectId,
    severity: "warning",
    title: `Design accepted, but no build tasks were made: ${task.description}`,
    detail: `The design for "${task.description}" was accepted. ${why}, so the tasks that would build it were not created.`,
    recommendation: `${first} Then start a new session for each slice listed at the end of the design record, in that order, each one after the slice before it is merged.${ask}`,
    link: `/projects/${projectId}/sessions/${session.id}`
  });
  patchImprovementTask(task.id, { designSlices: { taskIds: [], problem, at: new Date().toISOString() } });
  recordAutopilotEvent({ projectId, ruleId: "task_dispatch", kind: "automatic", summary: `No slices from the design for ${task.id}`, outcome: `${why}. An inbox item says what to do.`, refs: { sessionId: session.id } });
}

interface MissingSlice {
  slice: ParsedSlice;
  /** Set when the slice is in another record than the one the tasks are made from. */
  otherRecord?: string;
  why: string;
  /** The design or the slice's own words ask for a person. */
  ask: boolean;
}

/**
 * One text (a slice's title or the design's description) for an inbox item and `designSlices.problem`, in curly quotes.
 * It is redacted on its own and before its quotes change: the rule for `password="..."` knows straight quotes only, and
 * run over several texts at once it could take the next slice's number for part of a value. The quotes added at the end
 * close a value the text leaves open, for example because its title was cut; what redaction leaves of them is dropped.
 */
function quoted(text: string): string {
  const redacted = redactText(`${text}'"`).replace(/'?"$/, "");
  return `“${redacted.replace(/"/g, "”").replace(/'/g, "’")}”`;
}

/** Tells a person which slices of a merged design have no task, and returns the same as the design's `problem`. */
function reportMissingSlices(task: ImprovementTask, session: Session, record: string, total: number, missing: MissingSlice[]): string {
  const problem = [
    `${missing.length} of ${total} slices ${missing.length === 1 ? "was" : "were"} not queued as tasks.`,
    ...missing.map(({ slice, why }) => `Slice ${slice.number} (${quoted(slice.title)}) was not queued because ${why}.`)
  ].join(" ");
  const ask = missing.some((entry) => entry.ask) ? " This design, or a slice that was not queued, names something a person must decide: check with a person before you start such a session." : "";
  createAttentionItem({
    projectId: session.projectId,
    severity: "warning",
    title: `Design for ${task.id}: some slices were not queued`,
    detail: `The design for ${quoted(task.description)} was merged with its record ${record}. ${problem}`,
    recommendation: `For each slice named here, check whether a task with the same title, open or finished, already covers it; such a task can also belong to another design. If none does, start a new session for that slice from its design record. Later slices of the same record wait for a missing one, and the app asks whether to go on without it.${ask}`,
    link: `/projects/${session.projectId}/sessions/${session.id}`
  });
  return problem;
}

/**
 * Turns merged designs into slice tasks. For each design-first task whose session's work was accepted and merged, reads the
 * records the merge added and queues one task per slice (at most MAX_SLICES, first ones first). Safe to run on every
 * dispatcher pass: a task is handled once (`designSlices`), and each slice task has a review key, so a retry after a
 * crash creates nothing twice. A slice that is not queued (past the limit, in a second record, or an open task has
 * its title) is named in `designSlices.problem` and in one inbox item. An accepted design that will not be merged, or
 * counts as merged without a merge commit, is reported instead. Returns the ids of the tasks created.
 */
export function createDesignSlices(projectId: string, options: { read?: ReadDesignRecords; mode?: GitRuntimeMode } = {}): string[] {
  const read = options.read ?? readAddedDesignRecords;
  const created: string[] = [];
  const pending = listImprovementTasks("deployed").filter((task) => task.projectId === projectId && isDesignFirst(task) && !task.designSlices && task.dispatchSessionId);
  for (const task of pending) {
    const session = getSessionById(task.dispatchSessionId!);
    const isMerged = session?.integrationState?.status === "merged";
    const merged = isMerged ? session.integrationState!.mergedCommit : undefined;
    if (!merged) {
      if (session?.status === "completed" && (isMerged || !mergeMayCome(session))) reportNoSlices(task, session, isMerged ? mergeUnknown(session) : unmerged(session));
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
      createAttentionItem({
        projectId,
        severity: "warning",
        title: `Design for ${task.id} was merged without slices`,
        detail: `${task.id} ("${task.description}") was built design first in ${session!.id}. ${problem} No slice tasks were created.`,
        recommendation: "Add the slices to the record in a follow-up task, or queue the build as ordinary tasks."
      });
      patchImprovementTask(task.id, { designSlices: { taskIds: [], problem, at } });
      recordAutopilotEvent({ projectId, ruleId: "task_dispatch", kind: "automatic", summary: `No slices from the design for ${task.id}`, outcome: problem, refs: { sessionId: session!.id } });
      continue;
    }
    const taskIds: string[] = [];
    const missing: MissingSlice[] = [];
    for (const slice of chosen.slices) {
      const wholeTitle = `${task.description} (slice ${slice.number}: ${slice.title})`;
      const detail = `Slice ${slice.number} of the design in ${chosen.file.path}, written for ${task.id} and merged from ${session!.id}.`;
      // The marks read the whole wording, never the shortened title.
      const marks = sliceMarks(task, [wholeTitle, detail, slice.uncut ?? slice.body].join("\n"));
      const ask = Boolean(marks.askBeforeStart || marks.askPlanApproval);
      if (slice.number > MAX_SLICES) {
        missing.push({ slice, why: `the app queues at most ${MAX_SLICES} slices of one design`, ask });
        continue;
      }
      const title = sliceTaskTitle(task.description, slice);
      const made = createImprovementTaskFromPlaybook({
        projectId,
        sourceSessionId: session!.id,
        title,
        detail,
        recommendation: sliceRecommendation(slice.body, wholeTitle, title),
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
      if (!made) {
        missing.push({ slice, why: "an open task already has the same title", ask });
        continue;
      }
      taskIds.push(made.id);
      // Made by an earlier pass that stopped before the design was marked as handled: the marks are added to it.
      if (JSON.stringify([made.askBeforeStart, made.askPlanApproval]) !== JSON.stringify([marks.askBeforeStart, marks.askPlanApproval])) patchImprovementTask(made.id, marks);
    }
    for (const { file, slices } of chosen.others) {
      for (const slice of slices) {
        const marks = sliceMarks(task, slice.uncut ?? `${slice.title}\n${slice.body}`);
        missing.push({ slice, otherRecord: file.path, why: `it is in another record, ${file.path}, and the app makes tasks from one record`, ask: Boolean(marks.askBeforeStart || marks.askPlanApproval) });
      }
    }
    const total = taskIds.length + missing.length;
    // Before the design counts as handled: a stop between the two writes repeats the report instead of losing it.
    const problem = missing.length ? reportMissingSlices(task, session!, chosen.file.path, total, missing) : undefined;
    patchImprovementTask(task.id, { designSlices: { taskIds, record: chosen.file.path, ...(problem ? { problem } : {}), at } });
    created.push(...taskIds);
    const missingNumbers = missing.map((entry) => `${entry.slice.number}${entry.otherRecord ? ` of ${entry.otherRecord}` : ""}`);
    if (missing.length) logger.warn("some design slices were not queued", { projectId, sessionId: session!.id, taskId: task.id, slices: missingNumbers });
    recordAutopilotEvent({
      projectId,
      ruleId: "task_dispatch",
      kind: "automatic",
      summary: `Queued ${taskIds.length} of ${total} slices from the design for ${task.id}`,
      outcome: `${chosen.file.path}: ${taskIds.join(", ") || "no tasks"}.${missingNumbers.length ? ` Not queued: slice ${missingNumbers.join(", ")}. An inbox item says why.` : ""}`,
      refs: { sessionId: session!.id }
    });
    logger.info("design slices queued", { projectId, sessionId: session!.id, taskId: task.id, record: chosen.file.path, sliceTaskIds: taskIds });
  }
  return created;
}

/** For a task page or status: the design a slice belongs to, or the slices a design produced. */
export function designSummary(taskId: string): string | undefined {
  const task = getImprovementTask(taskId);
  if (!task) return undefined;
  if (task.design) return `Slice ${task.design.slice} of ${task.design.record} (from ${task.design.fromTaskId})`;
  if (task.designSlices?.taskIds.length) {
    const { record, taskIds, problem } = task.designSlices;
    return `Design ${record} queued ${taskIds.join(", ")}${problem ? `. ${problem}` : ""}`;
  }
  if (task.designSlices) return `No build tasks from this design${task.designSlices.problem ? `: ${task.designSlices.problem}` : ""}`;
  return isDesignFirst(task) ? "Design first" : undefined;
}
