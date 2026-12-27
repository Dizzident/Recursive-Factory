import { createHash } from "node:crypto";

import { isQuestionKey } from "@/lib/autonomy/decision-keys";
import { requestDecisionAgain } from "@/lib/autonomy/decisions";
import { getImprovementTask, getProjectMaxParallelSessions, getSessionById, improvementTaskProjectId, listAttentionItems, listImprovementTasks, patchImprovementTask, updateImprovementTaskStatus, withdrawDecisionItem } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import type { AttentionItem, DecisionAction, ImprovementTask, IntegrationState, Session, SkippedSlice } from "@/lib/types";

/**
 * The order of a design's slices: each is built on the ones before it, so it starts only once their work is merged. When
 * an earlier slice cannot be shown to be merged and no longer will be by itself, the later ones stay where they are and
 * one question is asked: go on without it, or drop them. An administrator, a power user of the project or its operator
 * account, which is an AI's, may answer it (`canAnswerDecision`, lib/autonomy/decisions.ts). Nothing here starts a slice.
 */

const SENT_BACK = new Set<string | undefined>(["conflict", "checks_failed", "changes_requested"] satisfies Array<IntegrationState["status"]>);

/**
 * Whether accepted work may still be merged. Work without a state was never queued. Work that was sent back is queued
 * again when it is accepted, but not once the project runs one session at a time. Escalated work has its own question.
 */
export function mergeMayCome(session: Session): boolean {
  const state = session.integrationState;
  return state !== undefined && !(SENT_BACK.has(state.status) && getProjectMaxParallelSessions(session.projectId) <= 1);
}

/** `lost`: its merge can no longer be shown; the text says why, reads after a comma ("which …"), and is the same while nothing changes. */
type Standing = "merged" | "coming" | { lost: string };

/**
 * How far a slice's work is. A task closed as a duplicate, or as already fixed, is followed to the task that has the work
 * now. A project that runs one session at a time has no integration branch, so accepted work counts there; so does a task
 * a person marked deployed without a session.
 */
function standing(task: ImprovementTask, slice: ImprovementTask, seen: ReadonlySet<string> = new Set()): Standing {
  if (seen.has(task.id)) return { lost: "was merged into itself" };
  if (task.status === "rejected") {
    const nextId = task.mergedIntoTaskId ?? task.closedAsFixedByTaskId;
    if (!nextId) return { lost: "was closed without being built" };
    const next = getImprovementTask(nextId);
    if (!next || improvementTaskProjectId(next) !== improvementTaskProjectId(slice)) return { lost: `was closed in favour of ${nextId}, which is gone` };
    const now = standing(next, slice, new Set([...seen, task.id]));
    if (now === "merged") return now;
    if (next.design?.fromTaskId === slice.design!.fromTaskId && next.design.slice > slice.design!.slice) return { lost: `was closed in favour of ${nextId}, a later slice that waits for it` };
    return now === "coming" ? now : { lost: `was closed in favour of ${nextId}, which ${now.lost}` };
  }
  if (task.status === "queued") return task.dispatchState === "declined" ? { lost: "was turned down" } : "coming";
  if (!task.dispatchSessionId) return task.status === "deployed" ? "merged" : "coming";
  const session = getSessionById(task.dispatchSessionId);
  if (!session) return { lost: "has no session record any more, so the app cannot tell whether its work was merged" };
  if (session.integrationState?.status === "merged") return "merged";
  if (session.status === "failed") return { lost: "ended without its work being accepted" };
  if (session.status !== "completed") return "coming";
  if (!session.integrationState && getProjectMaxParallelSessions(session.projectId) <= 1) return "merged";
  if (session.integrationState?.reacceptanceRequired) return { lost: "was accepted, but its work is kept out of the merged code" };
  return mergeMayCome(session) ? "coming" : { lost: "was accepted, but the app did not merge its work" };
}

const slicesOf = (task: ImprovementTask) => {
  const projectId = improvementTaskProjectId(task);
  return listImprovementTasks("all").filter((other) => other.design?.fromTaskId === task.design!.fromTaskId && improvementTaskProjectId(other) === projectId);
};

/** The slices before this one that are not merged, first ones first, each with its tasks and where it stands. */
function earlierSlices(task: ImprovementTask): Array<{ number: number; ids: string[]; now: Exclude<Standing, "merged"> }> {
  if (!task.design || task.design.slice <= 1) return [];
  const slices = slicesOf(task);
  return Array.from({ length: task.design.slice - 1 }, (_, index) => index + 1).flatMap((number) => {
    const tasks = slices.filter((other) => other.design!.slice === number);
    const all = tasks.map((other) => ({ id: other.id, now: standing(other, other) }));
    const lost = all.flatMap(({ id, now }) => (typeof now === "object" ? [`${id} ${now.lost}`] : []));
    if (tasks.length && all.every(({ now }) => now === "merged")) return [];
    const now = !tasks.length ? { lost: "it has no task" } : lost.length ? { lost: lost.join("; ") } : ("coming" as const);
    return [{ number, ids: tasks.map((other) => other.id), now }];
  });
}

/** Whether the answer was to go on without this slice, for the very state it is in now. */
const isSkipped = (task: ImprovementTask, number: number, why: string) => Boolean(task.design?.goOnWithout?.some((skip) => skip.slice === number && skip.why === why));

/** The earlier slices that hold this one back and will not be merged by themselves. */
const lostSlices = (task: ImprovementTask): SkippedSlice[] =>
  earlierSlices(task).flatMap(({ number, now }) => (now !== "coming" && !isSkipped(task, number, now.lost) ? [{ slice: number, why: now.lost }] : []));

/**
 * Why a slice cannot start yet: all slices before it must be merged. "deployed" is not enough, because a task has that
 * status once its work is accepted. Only an answer to the question about it lets it go on without an earlier one
 * (`syncSliceQuestions`), and only without the one the question named. Undefined for a first slice and any other task.
 */
export function waitsForEarlierSlice(task: ImprovementTask): string | undefined {
  for (const { number, ids, now } of earlierSlices(task)) {
    if (now === "coming") return `Waiting for slice ${number} of the same design (${ids.join(", ")}): a slice starts only after the slices before it are merged.`;
    if (!isSkipped(task, number, now.lost)) return `Waiting for slice ${number} of the same design, which will not be merged by itself: ${now.lost}. ${isAsked(task, number, now.lost) ? "An open question asks whether to go on without it." : "Nothing starts until you decide whether to go on without it. The app asks once this task waits in the queue and new tasks are neither paused nor on hold."}`;
  }
  return undefined;
}

/** Whether the question about this slice's wait is open now. While new work is paused or on hold none is asked. */
const isAsked = (task: ImprovementTask, slice: number, why: string): boolean =>
  listAttentionItems({ projectIds: [improvementTaskProjectId(task) ?? ""], status: "open" }).some(({ decision }) => {
    const action = decision?.action;
    return action?.type === "record_only" && action.topic === "earlier_slice" && action.taskIds.includes(task.id) && action.skip.some((skip) => skip.slice === slice && skip.why === why);
  });

type SliceAction = Extract<DecisionAction, { topic: "earlier_slice" }>;

const isWaitingSlice = (task: ImprovementTask | undefined): task is ImprovementTask =>
  task?.status === "queued" && Boolean(task.design) && !task.dispatchSessionId && task.dispatchState !== "declined" && task.dispatchState !== "planning";

const baseKey = (fromTaskId: string) => `earlier-slice:${fromTaskId}`;

/**
 * One open question for each design whose waiting slices are stuck behind a lost one, whatever else the project is doing.
 * It is replaced when what it says has changed, and withdrawn when nothing is stuck any more.
 */
export function syncSliceQuestions(projectId: string): void {
  const stuck = new Map<string, Array<{ task: ImprovementTask; lost: SkippedSlice[] }>>();
  for (const stored of listImprovementTasks("queued")) {
    if (!isWaitingSlice(stored) || improvementTaskProjectId(stored) !== projectId) continue;
    const task = forgetEndedSkips(stored);
    const lost = lostSlices(task);
    if (lost.length) stuck.set(task.design!.fromTaskId, [...(stuck.get(task.design!.fromTaskId) ?? []), { task, lost }]);
  }
  const wanted = [...stuck].map(([fromTaskId, waiting]) => {
    waiting.sort((a, b) => a.task.design!.slice - b.task.design!.slice);
    const skip = [...new Map(waiting.flatMap(({ lost }) => lost).map((entry) => [entry.slice, entry])).values()].sort((a, b) => a.slice - b.slice);
    const taskIds = waiting.map(({ task }) => task.id);
    const key = `${baseKey(fromTaskId)}:s${createHash("sha256").update(JSON.stringify([skip, taskIds])).digest("hex").slice(0, 16)}`;
    return { fromTaskId, waiting: waiting.map(({ task }) => task), skip, taskIds, key };
  });
  for (const item of listAttentionItems({ projectIds: [projectId], status: "open" })) {
    const action = item.decision?.action;
    if (action?.type === "record_only" && action.topic === "earlier_slice" && !wanted.some(({ key }) => isQuestionKey(item.decision!.dedupeKey, key))) withdrawDecisionItem(item.id);
  }
  for (const { fromTaskId, waiting, skip, taskIds, key } of wanted) {
    const design = getImprovementTask(fromTaskId);
    const names = `slice${skip.length === 1 ? "" : "s"} ${skip.map((entry) => entry.slice).join(", ")}`;
    // An answer given a moment ago may still be being carried out: it is not asked again.
    requestDecisionAgain(
      {
        projectId,
        dedupeKey: key,
        title: `A design is stuck at ${names}: ${redactText(design?.description ?? waiting[0].design!.record)}`.slice(0, 200),
        question: `The later slices of this design wait for ${names}, which will not be merged without you. Go on without ${skip.length === 1 ? "it" : "them"}, or drop the later slices?`,
        context: [
          `Design: ${waiting[0].design!.record} (from ${fromTaskId}).`,
          ...skip.map((entry) => `Slice ${entry.slice}: ${entry.why}.`),
          "",
          "Waiting:",
          ...waiting.map((task) => `- ${task.id}: ${task.description}`),
          "",
          `The waiting slices were designed to be built on ${names}, so check that they still make sense. Until you answer they stay in the queue and nothing starts.`
        ].join("\n"),
        options: [
          { id: "go_on", label: "Go on without it", description: `The slices listed no longer wait for ${names}. They still wait for every other slice before them, and each still needs its usual approvals and plan.` },
          { id: "drop", label: "Drop the later slices", description: `Reject ${taskIds.join(", ")}. You can requeue them on the improvement pipeline.` }
        ],
        ruleId: "task_dispatch",
        link: `/improvement-pipeline?taskId=${taskIds[0]}`,
        // The design's session, so that the answer counts as one about this design and about no other session.
        action: { type: "record_only", topic: "earlier_slice", sessionId: waiting[0].sourceSessionId, fromTaskId, skip, taskIds },
        basis: { reason: "A slice is built on the slices before it, and the app cannot tell whether the rest still makes sense without one of them." }
      },
      { mayBeInProgress: true }
    );
  }
}

/** A go-ahead without a slice ends when that slice is no longer in the state it was given for (it was queued again, say). */
function forgetEndedSkips(task: ImprovementTask): ImprovementTask {
  const { design } = task;
  if (!design?.goOnWithout?.length) return task;
  const now = earlierSlices(task);
  const kept = design.goOnWithout.filter((skip) => now.some((entry) => entry.number === skip.slice && entry.now !== "coming" && entry.now.lost === skip.why));
  if (kept.length === design.goOnWithout.length) return task;
  return patchImprovementTask(task.id, { design: { ...design, goOnWithout: kept } }) ?? task;
}

/** Carries out the answer (`answerDecision` calls it in place of a continuation), for the slices it named that still wait for a slice in the state the question described. */
export function answerSliceQuestion(item: AttentionItem, optionId: string): string {
  const action = item.decision!.action as SliceAction;
  const waiting = action.taskIds
    .map((id) => getImprovementTask(id))
    .filter((task) => isWaitingSlice(task) && improvementTaskProjectId(task) === item.projectId && task.design!.fromTaskId === action.fromTaskId)
    .flatMap((task) => {
      const lost = lostSlices(task!).filter((entry) => action.skip.some((asked) => asked.slice === entry.slice && asked.why === entry.why));
      return lost.length ? [{ task: task!, lost }] : [];
    });
  if (!waiting.length) return "The slices no longer wait for this; nothing changed.";
  const ids = waiting.map(({ task }) => task.id).join(", ");
  if (optionId === "drop") {
    for (const { task } of waiting) updateImprovementTaskStatus(task.id, "rejected");
    return `Dropped: ${ids}.`;
  }
  if (optionId !== "go_on") return "Nothing changed.";
  for (const { task, lost } of waiting) {
    const design = task.design!;
    patchImprovementTask(task.id, { design: { ...design, goOnWithout: [...(design.goOnWithout ?? []).filter((skip) => !lost.some((entry) => entry.slice === skip.slice)), ...lost] } });
  }
  return `Going on without slice ${action.skip.map((entry) => entry.slice).join(", ")}: ${ids}. Their usual approvals and plans still apply.`;
}
