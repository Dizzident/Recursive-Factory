/**
 * The limits of the owners' review, in code: who wins an objection, which tasks may be changed, the caps, and when a task
 * must ask before it starts. Model output only proposes; nothing here closes, rewords or merges a task.
 */
import { requestDecision } from "@/lib/autonomy/decisions";
import { OWNERS_REVIEW_NOTE_PREFIX, taskPriority } from "@/lib/autonomy/dispatcher";
import { detectHardStops, HARD_STOPS } from "@/lib/autonomy/policy";
import { getLogger } from "@/lib/logging/logger";
import {
  createImprovementTaskFromPlaybook,
  getImprovementTask,
  getPlaybook,
  getPlaybookRun,
  improvementTaskProjectId,
  listImprovementTasks,
  patchImprovementTask
} from "@/lib/mock-db";
import { postOwnersChat } from "@/lib/owners-chat";
import { OWNER_TASK_LABELS, UX_DESIGNER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { matchesAny } from "@/lib/playbooks/ownership";
import type { ChairAction, ChairEntry } from "@/lib/playbooks/joint-review";
import { oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";
import type { AskBeforeStart, ImprovementTask, Playbook } from "@/lib/types";
import {
  discussData,
  MAX_NEW_TASKS,
  MAX_PRIORITY_CHANGES,
  OWNERS_REVIEW,
  prioritiseData,
  reviewData,
  tookPart
} from "@/lib/workflows/owners-review/data";
import type { Discussion, ReviewItem, ReviewOutcome } from "@/lib/workflows/owners-review/data";
import { getRun, updateRun } from "@/lib/workflows/store";
import type { WorkflowRun } from "@/lib/workflows/types";

const logger = getLogger("workflows.owners-review");

const FILE_PATTERN = /\b(?:lib|app|components|tests|docs|scripts|screens|public)\/[\w\-.()[\]/]*\.[a-z]{1,4}\b/g;
const SESSION_TYPES: ReadonlySet<ImprovementTask["type"]> = new Set(["application_update", "scaffolding_update", "documentation_update"]);
/** Who wins inside their area, in this order: Security on security, then look and feel, then design. */
const AREA_ORDER = ["security-owner", UX_DESIGNER_TEMPLATE_KEY, "architect-owner"];

export interface Resolved {
  ref: string;
  ownerId: string;
  action: ChairAction;
  title: string;
  why: string;
  evidence: string[];
  taskId?: string;
  duplicateOf?: string;
  priority?: number;
  proposedChange?: string;
  reason: string;
  /** Owners who did not get their way. */
  dissent: string[];
  objections: Array<{ ownerId: string; reason: string }>;
  /** The disagreement involves a hard stop: a person decides. */
  disputed: boolean;
}

const areaRank = (owner: Pick<Playbook, "templateKey">) => {
  const at = AREA_ORDER.indexOf(owner.templateKey ?? "");
  return at === -1 ? AREA_ORDER.length : at;
};

/** Every installed owner whose area a change touches, by its paths and the task's labels, the winner first. */
export function areaOwners(owners: readonly Playbook[], paths: readonly string[], labels: readonly string[] = []): Playbook[] {
  return owners
    .filter(
      (owner) =>
        paths.some((path) => matchesAny(owner.ownedPaths, path) || matchesAny(owner.reviewPaths, path)) ||
        labels.some((label) => label === OWNER_TASK_LABELS[owner.templateKey ?? ""])
    )
    .sort((a, b) => areaRank(a) - areaRank(b));
}

function taskPaths(task: ImprovementTask | undefined): string[] {
  return task ? [...new Set(`${task.description}\n${task.proposedChange}`.match(FILE_PATTERN) ?? [])] : [];
}

function areaOfEntry(owners: readonly Playbook[], entry: Pick<Resolved, "evidence" | "taskId">): Playbook[] {
  const task = entry.taskId ? getImprovementTask(entry.taskId) : undefined;
  return areaOwners(owners, [...entry.evidence, ...taskPaths(task)], task?.labels);
}

/** Puts the chair's ranking together with the discussion (rule 4: on an objection the area's owner wins in its area). */
export function resolveList(items: readonly ReviewItem[], discussion: Discussion, ranked: readonly ChairEntry[], owners: readonly Playbook[]): Resolved[] {
  const name = (id: string) => owners.find((owner) => owner.id === id)?.name ?? id;
  const resolved = items.map((item) => {
    const chair = ranked.find((entry) => entry.ref === item.ref);
    const comment = item.comment;
    const own: ChairAction = item.finding ? "create" : comment!.action === "comment" ? "none" : comment!.action;
    // The chair may take an item or leave it, never turn it into something its author did not propose.
    const chairAction: ChairAction = chair && chair.action === own ? own : "none";
    const objections = discussion.objections.filter((objection) => objection.ref === item.ref && objection.ownerId !== item.ownerId);
    const task = comment ? getImprovementTask(comment.taskId) : undefined;
    const base: Resolved = {
      ref: item.ref,
      ownerId: item.ownerId,
      action: chairAction,
      title: item.finding?.title ?? `${comment!.action} ${comment!.taskId}`,
      why: item.finding?.why ?? comment!.reason,
      evidence: item.finding?.evidence ?? [],
      taskId: comment?.taskId,
      duplicateOf: comment?.duplicateOf,
      priority: chair?.priority ?? item.finding?.priority ?? comment?.priority,
      proposedChange: item.finding ? chair?.proposedChange : undefined,
      reason: chair?.reason || (item.finding?.why ?? comment!.reason),
      dissent: [],
      objections: objections.map(({ ownerId, reason }) => ({ ownerId, reason })),
      disputed: false
    };
    if (discussion.conceded.includes(item.ref)) return { ...base, action: "none" as const, reason: "Withdrawn by its author." };
    if (!objections.length) return base;
    const text = [base.title, base.why, base.proposedChange, task?.description, task?.proposedChange, ...objections.map((objection) => objection.reason)].join("\n");
    if (detectHardStops(text).length) return { ...base, action: own, disputed: true };
    const winner = areaOfEntry(owners, base)[0];
    const objectorNames = [...new Set(objections.map((objection) => name(objection.ownerId)))];
    if (winner && objections.some((objection) => objection.ownerId === winner.id)) return { ...base, action: "none" as const, dissent: [name(item.ownerId)] };
    if (winner && winner.id === item.ownerId) return { ...base, action: own, priority: chair?.priority ?? item.finding?.priority ?? comment?.priority, dissent: objectorNames };
    return { ...base, dissent: objectorNames };
  });
  // The chair's order; what it did not rank, and what is left alone, goes to the bottom.
  const position = (entry: Resolved) => {
    const at = ranked.findIndex((candidate) => candidate.ref === entry.ref);
    return (entry.action === "none" ? 2000 : 0) + (at === -1 ? 1000 : at);
  };
  return resolved.sort((a, b) => position(a) - position(b));
}

/**
 * Why the review may not change a task, or undefined when it may. A task is person-owned unless it can be shown to come
 * from an automatic playbook or owner run; the app does not record who set a priority.
 */
export function protection(task: ImprovementTask | undefined, projectId: string): string | undefined {
  if (!task || improvementTaskProjectId(task) !== projectId) return "there is no such task in this project";
  if (task.status !== "queued" || task.dispatchSessionId || task.dispatchState) return "it is not waiting in the queue";
  if (!SESSION_TYPES.has(task.type) || task.suspectedFixedByTaskId) return "it waits for another decision";
  const runId = /^playbook-run:(.+)$/.exec(task.sourceSessionId)?.[1];
  const source = runId ? getPlaybookRun(runId) : undefined;
  const automatic = source && source.projectId === projectId && source.trigger !== "manual" && !source.input && !source.startedByUserId;
  // Feedback triage turns what people filed into tasks.
  const fromFeedback = source && getPlaybook(source.playbookId)?.templateKey === "feedback-triage";
  if (!automatic || fromFeedback || task.triageKept || task.spendApprovedAt || task.holdReason === "rejected_plan") return "a person filed or prioritised it";
  return undefined;
}

export interface ApplyContext {
  run: WorkflowRun;
  owners: readonly Playbook[];
  /** A person answered the dispute decision: every task it creates or raises still asks before starting. */
  fromDispute?: boolean;
}

/** An owner took part when both its review and its reply arrived. */
function participated(run: WorkflowRun, ownerId: string): boolean {
  return tookPart(reviewData(run).reviews, ownerId) && tookPart(discussData(run).replies1, ownerId);
}

function askReasons(context: ApplyContext, entry: Resolved, text: string): AskBeforeStart | undefined {
  const { run, owners } = context;
  const categories = detectHardStops(text);
  const personInfluenced = Boolean(reviewData(run).personInfluenced);
  const area = areaOfEntry(owners, entry);
  const absent = area.filter((owner) => !participated(run, owner.id));
  const reasons = [
    categories.length ? `It names a safety topic (${categories.map((category) => HARD_STOPS[category].toLowerCase()).join("; ")}).` : "",
    personInfluenced ? "A person's chat message reached the owners' review that wrote it." : "",
    !area.length ? "The owners' review could not tell whose area it is." : "",
    absent.length ? `${absent.map((owner) => owner.name).join(" and ")} did not take part in the owners' review.` : "",
    context.fromDispute ? "The owners disagreed about it." : ""
  ].filter(Boolean);
  return reasons.length ? { reason: reasons.join(" "), categories, ...(personInfluenced ? { personInfluenced } : {}) } : undefined;
}

const createdBy = (run: WorkflowRun) => listImprovementTasks("all").filter((task) => task.reviewKey?.startsWith(`${run.id}:`));

export interface Applied {
  created: string[];
  changed: ReviewOutcome["changed"];
  /** One line per entry that was not done, and why. */
  skipped: string[];
}

function createTask(context: ApplyContext, entry: Resolved, result: Applied): void {
  const { run, owners } = context;
  const key = `${run.id}:${entry.ref}`;
  const made = createdBy(run);
  if (made.some((task) => task.reviewKey === key)) return;
  if (made.length >= MAX_NEW_TASKS) {
    result.skipped.push(`${entry.ref}: the limit of ${MAX_NEW_TASKS} new tasks per run is reached`);
    return;
  }
  const owner = owners.find((candidate) => candidate.id === entry.ownerId);
  const sourceRunId = reviewData(run).reviews?.[entry.ownerId]?.runId;
  if (!owner || !sourceRunId) return;
  const title = oneLine(redactText(entry.title), 180);
  const detail = truncateAtSentence(redactText(`${entry.why}${entry.evidence.length ? `\n\nEvidence: ${entry.evidence.join(", ")}` : ""}`), 3000);
  const proposedChange = truncateAtSentence(redactText(entry.proposedChange || `${title}\n${entry.why}`), 3000);
  const label = OWNER_TASK_LABELS[owner.templateKey ?? ""];
  const task = createImprovementTaskFromPlaybook({
    projectId: run.projectId,
    runId: sourceRunId,
    title,
    detail,
    recommendation: proposedChange,
    ownerPlaybookId: owner.id,
    labels: label ? [label] : undefined,
    priority: entry.priority ?? 50,
    reviewKey: key,
    // The dispatcher reads only the title and proposed change, so the check covers the detail as well and is stored.
    askBeforeStart: askReasons(context, entry, `${title}\n${proposedChange}\n${detail}`)
  });
  if (task) result.created.push(task.id);
  else result.skipped.push(`${entry.ref}: an open task with this title exists`);
}

function changePriority(context: ApplyContext, entry: Resolved, result: Applied): void {
  const { run, owners } = context;
  const taskId = entry.taskId!;
  const done = prioritiseData(getRun(run.id)!).changed ?? [];
  if (done.some((change) => change.taskId === taskId)) return;
  // Read again just before writing.
  const task = getImprovementTask(taskId);
  const why = protection(task, run.projectId);
  if (why || !task) {
    result.skipped.push(`${entry.ref} on ${taskId}: left alone, ${why}`);
    return;
  }
  const from = taskPriority(task);
  const raise = entry.action === "raise";
  const to = entry.priority !== undefined && (raise ? entry.priority > from : entry.priority < from) ? entry.priority : Math.min(100, Math.max(0, from + (raise ? 10 : -10)));
  if (to === from) return;
  if (!raise && areaOfEntry(owners, entry).some((owner) => !participated(run, owner.id))) {
    result.skipped.push(`${entry.ref} on ${taskId}: not lowered, an owner of its area did not take part`);
    return;
  }
  if (done.length >= MAX_PRIORITY_CHANGES) {
    result.skipped.push(`${entry.ref} on ${taskId}: the limit of ${MAX_PRIORITY_CHANGES} priority changes per run is reached`);
    return;
  }
  const reason = oneLine(redactText(entry.reason), 500);
  const note = `${OWNERS_REVIEW_NOTE_PREFIX}${reviewData(run).personInfluenced ? " (after a person's chat message; not an approval)" : ""} ${entry.action}d from ${from} to ${to}. ${reason}`;
  // Counted before it is written, so the cap holds across a restart.
  updateRun(run.id, (fresh) => {
    fresh.states.prioritise.data = { ...fresh.states.prioritise.data, changed: [...done, { taskId, from, to }] };
  });
  // A raise must not carry a task that nobody approved past the question it would have had.
  const askBeforeStart =
    raise && (!task.ownerApproved || context.fromDispute)
      ? { reason: "The owners' review raised its priority.", categories: detectHardStops(`${task.description}\n${task.proposedChange}\n${reason}`) }
      : undefined;
  patchImprovementTask(taskId, { priority: to, ownerNotes: [...(task.ownerNotes ?? []), note].slice(-40), ...(askBeforeStart ? { askBeforeStart } : {}) });
  result.changed.push({ taskId, from, to });
}

/** Does what the resolved list says, within the limits. Stops when the run has been cancelled. */
export function applyEntries(context: ApplyContext, entries: readonly Resolved[]): Applied {
  const result: Applied = { created: [], changed: [], skipped: [] };
  for (const entry of entries) {
    if (getRun(context.run.id)?.status === "cancelled") break;
    // A disputed item waits for the person's answer.
    if (entry.disputed && !context.fromDispute) continue;
    if (entry.action === "create") createTask(context, entry, result);
    else if (entry.action === "raise" || entry.action === "lower") changePriority(context, entry, result);
    else if (entry.action === "duplicate") {
      result.skipped.push(`${entry.ref}: ${entry.taskId} looks like a duplicate${entry.duplicateOf ? ` of ${entry.duplicateOf}` : ""}; a person may close it`);
    }
  }
  logger.info("owners review applied", { projectId: context.run.projectId, runId: context.run.id, created: result.created, changed: result.changed.map((change) => change.taskId), skipped: result.skipped.length });
  return result;
}

export function appliedText(result: Applied): string {
  return [
    `Tasks created: ${result.created.join(", ") || "none"}.`,
    `Priorities changed: ${result.changed.map((change) => `${change.taskId} ${change.from}->${change.to}`).join(", ") || "none"}.`,
    ...result.skipped.map((line) => `- ${line}`)
  ].join("\n");
}

/** One decision for every disagreement that involves a hard stop, with each owner's position. It never blocks the run. */
export function askAboutDisputes(run: WorkflowRun, disputed: readonly Resolved[], owners: readonly Playbook[]): string {
  const name = (id: string) => owners.find((owner) => owner.id === id)?.name ?? id;
  const context = disputed
    .map((entry) =>
      [
        `${entry.ref}: ${entry.action} "${entry.title}"${entry.priority !== undefined ? ` (priority ${entry.priority})` : ""}`,
        `- ${name(entry.ownerId)} proposes it: ${entry.why}`,
        ...entry.objections.map((objection) => `- ${name(objection.ownerId)} objects: ${objection.reason}`)
      ].join("\n")
    )
    .join("\n\n");
  return requestDecision({
    projectId: run.projectId,
    dedupeKey: `owners-review:${run.id}`,
    title: "The owners disagree about a safety topic",
    question: "The owners' review could not settle these. Should they be done as proposed?",
    context: truncateAtSentence(redactText(context), 8000),
    options: [
      { id: "apply", label: "Do them as proposed", description: "The same limits apply, and each new task still asks before it starts." },
      { id: "leave", label: "Leave them", description: "Nothing changes." }
    ],
    ruleId: "owner_review",
    link: `/projects/${run.projectId}/workflows/${run.id}`,
    membersOnly: true,
    action: { type: "owners_review_dispute", runId: run.id }
  }).item.id;
}

export async function answerOwnersReviewDispute(runId: string, projectId: string, apply: boolean): Promise<string> {
  const run = getRun(runId);
  if (!run || run.projectId !== projectId || run.templateKey !== OWNERS_REVIEW) return "The owners' review no longer exists.";
  if (!apply) return "Left as they are.";
  if (run.status === "cancelled") return "The run was cancelled, so nothing changed.";
  const { listConsultableOwners } = await import("@/lib/playbooks/consult");
  const result = applyEntries({ run, owners: listConsultableOwners(projectId), fromDispute: true }, prioritiseData(run).disputed ?? []);
  postOwnersChat({
    projectId,
    runId,
    runKind: "workflow",
    key: "dispute",
    authorType: "app",
    authorName: "Recursive Factory",
    personInfluenced: Boolean(reviewData(run).personInfluenced),
    text: `A person decided the disagreement.\n${appliedText(result)}`,
    taskIds: [...result.created, ...result.changed.map((change) => change.taskId)]
  });
  return `Done within the limits: ${result.created.length} task(s) created, ${result.changed.length} priority change(s).`;
}
