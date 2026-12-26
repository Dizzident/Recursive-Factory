/**
 * Looks for stuck work in the app's own records. No model is involved: every finding has stable ids, a state or
 * attempt count, and a cause written from a fixed template.
 */
import { failureCount } from "@/lib/autonomy/guards";
import { findInterruptedSessions } from "@/lib/autonomy/recovery";
import { areNewTasksHeld, isDispatchPaused } from "@/lib/dispatch/pause";
import { REASON_TEXT } from "@/lib/dispatch/cadence";
import { readDispatcherStatus } from "@/lib/dispatch/status";
import { usageLimitedUntil } from "@/lib/dispatch/usage-limit";
import { isHeld, queuedTasksFor } from "@/lib/autonomy/dispatcher";
import {
  getImprovementTask,
  getProjectMaxParallelSessions,
  getSessionById,
  improvementTaskProjectId,
  listAttentionItems,
  listAutopilotAudit,
  listImprovementTasks,
  listSessionsForProject
} from "@/lib/mock-db";
import { oneLine, redactText } from "@/lib/playbooks/text";
import { HELD_BACK, isHeldBackSession, isHeldBackTask } from "@/lib/team-manager/held-back";
import { getRun, listRuns } from "@/lib/workflows/store";
import type { WorkflowRun } from "@/lib/workflows/types";
import type { TeamManagerState } from "@/lib/team-manager/store";
import type { AttentionItem, ImprovementTask, Session, IntegrationState } from "@/lib/types";

export const WAITING_APPROVED_MS = 2 * 60 * 60_000;
export const IDLE_MS = 60 * 60_000;
export const SENT_BACK_MORE_THAN = 2;
export const CONFLICT_REPEATS = 2;
export const PLAN_FAILURES = 2;
export const HELD_ATTEMPTS = 3;
export const HELD_REPLANS = 2;
export const WORKFLOW_FAILED_WINDOW_MS = 24 * 60 * 60_000;
export const DISPATCH_UNCHANGED_MS = 2 * 60 * 60_000;
export const DECISION_OPEN_MS = 24 * 60 * 60_000;
const AUDIT_SCANNED = 500;

export type FindingKind =
  | "waiting_approved"
  | "interrupted_session"
  | "idle_session"
  | "sent_back_often"
  | "integration_conflict"
  | "plan_failed"
  | "plan_failing_twice"
  | "task_held"
  | "lost_session"
  | "workflow_failed"
  | "dispatch_stuck"
  | "decision_open";

export type FindingOperation = "resume" | "retry_plan" | "nudge" | "requeue";

export interface Finding {
  /** `<kind>:<targetId>`, stable across runs. */
  id: string;
  kind: FindingKind;
  targetType: "session" | "task" | "workflow_run" | "decision" | "project";
  targetId: string;
  /** A state or attempt count; a change in it is a real change. Never an age or the time now. */
  state: string;
  title: string;
  cause: string;
  recommendation: string;
  /** What the app would try, if the choice for it was accepted. */
  operation?: FindingOperation;
}

const older = (iso: string | undefined, ms: number, now: Date) => Boolean(iso) && now.getTime() - Date.parse(iso!) >= ms;
const titleOf = (text: string) => oneLine(redactText(text.split("\n").find((line) => line.trim()) ?? "(untitled)"), 80);

function finding(input: Omit<Finding, "id">): Finding {
  return { id: `${input.kind}:${input.targetId}`, ...input };
}

export function openDecisions(projectId: string): AttentionItem[] {
  return listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.kind === "decision" && item.decision);
}

/**
 * A decision a person still has to answer about this session or one of its tasks. A workflow decision names a run, so
 * the run's subject counts; where the run is gone, or for an owners' review dispute (which may cover any task), the
 * answer is yes.
 */
export function decisionAbout(projectId: string, target: { sessionId?: string; taskId?: string }): boolean {
  return openDecisions(projectId).some((item) => {
    const action = item.decision!.action as { type: string; runId?: string; sessionId?: string; taskId?: string; taskIds?: string[] };
    if (action.type === "owners_review_dispute") return target.taskId !== undefined;
    let about: { sessionId?: string; taskId?: string; taskIds?: string[] } = action;
    if (action.type === "workflow_step") {
      const run = getRun(action.runId!);
      if (!run) return true;
      about = run.subject;
    }
    return (
      (target.sessionId !== undefined && about.sessionId === target.sessionId) ||
      (target.taskId !== undefined && (about.taskId === target.taskId || Boolean(about.taskIds?.includes(target.taskId))))
    );
  });
}

export function sentBackCount(sessionId: string): number {
  return Math.max(0, ...(["checks", "owner_review", "integration_update", "unfinished"] as const).map((kind) => failureCount(kind, sessionId)));
}

/** Where a branch that keeps failing to combine stands now. */
const INTEGRATION_SENTENCES: Readonly<Record<Exclude<IntegrationState["status"], "merged" | "queued">, string>> = {
  merging: "It is being combined now.",
  conflict: "It conflicts with other work.",
  checks_failed: "The checks failed.",
  changes_requested: "The review asked for changes.",
  awaiting_review: "It is waiting for a review.",
  escalated: "It is waiting for a person."
};

function sessionFindings(projectId: string, sessions: Session[], now: Date): Finding[] {
  const found: Finding[] = [];
  const interrupted = new Set(findInterruptedSessions(now).map((session) => session.id));
  for (const session of sessions) {
    const base = { targetType: "session" as const, targetId: session.id };
    const name = `${session.id} (${isHeldBackSession(session.id) ? HELD_BACK : titleOf(session.initialPrompt)})`;
    if (session.status === "approved" && older(session.updatedAt, WAITING_APPROVED_MS, now)) {
      found.push(
        finding({
          ...base,
          kind: "waiting_approved",
          state: "approved",
          title: `Approved but not started: ${name}`,
          cause: session.waitReason ? `It is waiting: ${oneLine(redactText(session.waitReason), 200)}` : "Its plan is approved and nothing has started it.",
          recommendation: "Open the session and start it, or free the slot or area it waits for."
        })
      );
    }
    if (session.status === "executing") {
      const turn = session.agentTurn;
      if (interrupted.has(session.id) && older(session.updatedAt, IDLE_MS, now)) {
        found.push(
          finding({
            ...base,
            kind: "interrupted_session",
            state: `resumes:${failureCount("resume", session.id)}`,
            title: `Interrupted: ${name}`,
            cause: "The session is executing but no agent process runs and its last turn did not finish.",
            recommendation: "Resume it, or stop it if the work is no longer wanted.",
            operation: "resume"
          })
        );
      } else if (turn?.state === "idle" && older(turn.endedAt, IDLE_MS, now) && !decisionAbout(projectId, { sessionId: session.id })) {
        found.push(
          finding({
            ...base,
            kind: "idle_session",
            state: `turn:${turn.endedAt}`,
            title: `Idle with no progress: ${name}`,
            cause: "The agent ended its turn and nothing followed: no question is open and the session is not finished.",
            recommendation: "Open the session and send the agent a message, or accept or stop the work.",
            operation: "nudge"
          })
        );
      }
    }
    const open = session.status === "executing" || session.status === "approved" || session.status === "refining";
    const sentBack = sentBackCount(session.id);
    if (open && sentBack > SENT_BACK_MORE_THAN) {
      found.push(
        finding({
          ...base,
          kind: "sent_back_often",
          state: `count:${sentBack}`,
          title: `Sent back more than twice: ${name}`,
          cause: `The work has been sent back ${sentBack} times.`,
          recommendation: "Read what the reviews asked for; change the task or the rule that keeps failing it."
        })
      );
    }
    const integration = session.integrationState;
    if (integration && integration.status !== "merged" && integration.status !== "queued" && integration.attempts >= CONFLICT_REPEATS) {
      found.push(
        finding({
          ...base,
          kind: "integration_conflict",
          state: `attempts:${integration.attempts}`,
          title: `Integration keeps failing: ${name}`,
          cause: `Combining its branch failed or was sent back ${integration.attempts} times. ${INTEGRATION_SENTENCES[integration.status]}`,
          recommendation: "Look at the files that conflict or the failing check; parallel work may need to be ordered."
        })
      );
    }
    const job = session.planJob;
    if (job?.state === "failed" && session.status === "refining") {
      found.push(
        finding({
          ...base,
          kind: "plan_failed",
          state: `job:${job.id}`,
          title: `Planning failed: ${name}`,
          cause: `The last plan proposal failed: ${oneLine(redactText(job.error ?? "no reason recorded"), 200)}`,
          recommendation: job.stoppedAtCap ? "Ask for less in one plan, or choose another model for the planner, then propose the plan again." : "Propose the plan again, or fix what the error names first.",
          ...(job.stoppedAtCap ? {} : { operation: "retry_plan" as const })
        })
      );
    }
  }
  return found;
}

/**
 * The last failed planning attempts that named the task, newest first: what the app says of each, and what two with the same
 * reason have in common. An entry from before `cause` was stored holds the reason itself.
 */
function planFailures(projectId: string, taskId: string): Array<{ said: string; cause: string }> {
  return listAutopilotAudit(projectId, AUDIT_SCANNED)
    .filter((entry) => entry.summary.startsWith("Could not plan work for ") && (entry.refs?.taskIds ?? "").split(",").includes(taskId))
    .map((entry) => {
      const said = oneLine(redactText(entry.outcome), 200);
      return { said, cause: entry.refs?.cause ?? said };
    });
}

function taskFindings(projectId: string, tasks: ImprovementTask[]): Finding[] {
  const found: Finding[] = [];
  for (const task of tasks) {
    const base = { targetType: "task" as const, targetId: task.id };
    const name = `${task.id} (${isHeldBackTask(task) ? HELD_BACK : titleOf(task.description)})`;
    if (task.dispatchSessionId && (task.status === "testing" || task.status === "queued")) {
      const session = getSessionById(task.dispatchSessionId);
      if (!session || session.status === "failed") {
        found.push(
          finding({
            ...base,
            kind: "lost_session",
            state: `session:${task.dispatchSessionId}`,
            title: `Task lost its session: ${name}`,
            cause: session ? `Its session ${session.id} failed and the task was not put back in the queue.` : "The session working on it no longer exists.",
            recommendation: "Put the task back in the queue.",
            operation: "requeue"
          })
        );
      }
      continue;
    }
    if (task.status !== "queued") continue;
    const attempts = task.dispatchAttempts ?? 0;
    const replans = task.ownerReplans ?? 0;
    const reasons = attempts >= PLAN_FAILURES && task.holdReason === "failure" ? planFailures(projectId, task.id) : [];
    if (reasons.length >= PLAN_FAILURES && reasons[0].cause === reasons[1].cause) {
      found.push(
        finding({
          ...base,
          kind: "plan_failing_twice",
          state: `attempts:${attempts}`,
          title: `Planning fails the same way: ${name}`,
          cause: `The last two plans failed with: ${reasons[0].said}`,
          recommendation: "Fix the cause or rewrite the task; another try alone will fail again.",
          operation: "retry_plan"
        })
      );
    } else if (attempts >= HELD_ATTEMPTS || replans >= HELD_REPLANS) {
      found.push(
        finding({
          ...base,
          kind: "task_held",
          state: `attempts:${attempts};replans:${replans}`,
          title: `Held or re-planned repeatedly: ${name}`,
          cause: `It failed ${attempts} time(s) and the owners sent its plan back ${replans} time(s).`,
          recommendation: "Narrow or clarify the task, or decide the owners' objection."
        })
      );
    }
  }
  return found;
}

/** The run works on held-back text: its title, step details and thread may quote it. */
export function isHeldBackRun(run: Pick<WorkflowRun, "subject">): boolean {
  return Boolean((run.subject.sessionId && isHeldBackSession(run.subject.sessionId)) || run.subject.taskIds?.some((id) => isHeldBackTask(getImprovementTask(id))));
}

/** A finding about held-back work keeps only the app's own words. */
function withoutHeldText(found: Finding): Finding {
  const held =
    (found.targetType === "session" && isHeldBackSession(found.targetId)) || (found.targetType === "task" && isHeldBackTask(getImprovementTask(found.targetId)));
  return held ? { ...found, cause: "Its text is held back. Open it in the app." } : found;
}

function workflowFindings(projectId: string, now: Date): Finding[] {
  return listRuns(projectId)
    .filter((run) => run.status === "failed" && now.getTime() - Date.parse(run.finishedAt ?? run.updatedAt) < WORKFLOW_FAILED_WINDOW_MS)
    .map((run) => {
      // The owners' review quotes its chat, which a person writes in.
      const quiet = run.templateKey === "owners-review" ? "Owners' review" : isHeldBackRun(run) ? HELD_BACK : undefined;
      const detail = Object.values(run.states)
        .filter((state) => state.outcome === "failed")
        .map((state) => state.detail ?? state.reasons?.join("; ") ?? "")
        .filter(Boolean)[0];
      return finding({
        kind: "workflow_failed",
        targetType: "workflow_run",
        targetId: run.id,
        state: "failed",
        title: `Workflow run failed: ${quiet ?? oneLine(redactText(run.title), 80)}`,
        cause: quiet ? "A step failed." : oneLine(redactText(detail ?? "A step failed."), 200),
        recommendation: "Open the run's thread and decide whether to run it again."
      });
    });
}

/**
 * Work waits, slots are free and the dispatcher has given the same reason for a long time. A pause or hold a person set and a
 * used-up subscription are expected waits.
 */
function dispatchFinding(
  projectId: string,
  sessions: Session[],
  previous: TeamManagerState["dispatch"],
  now: Date
): { finding?: Finding; observed?: TeamManagerState["dispatch"] } {
  const status = readDispatcherStatus(projectId);
  const waiting = queuedTasksFor(projectId).filter((task) => !isHeld(task, now));
  const running = sessions.filter((session) => session.status === "executing").length;
  if (!status || !waiting.length || running >= getProjectMaxParallelSessions(projectId) || isDispatchPaused(projectId) || areNewTasksHeld(projectId) || usageLimitedUntil(now)) {
    return {};
  }
  const observed = previous?.code === status.code ? previous : { code: status.code, since: now.toISOString() };
  if (!older(observed.since, DISPATCH_UNCHANGED_MS, now)) return { observed };
  return {
    observed,
    finding: finding({
      kind: "dispatch_stuck",
      targetType: "project",
      targetId: projectId,
      state: `code:${status.code}`,
      title: "Work is queued and slots are free, but nothing starts",
      cause: `The dispatcher has said the same for a long time: ${REASON_TEXT[status.code] ?? status.code}`,
      recommendation: "Check the project page's dispatcher line and the open decisions."
    })
  };
}

function decisionFindings(projectId: string, now: Date): Finding[] {
  return openDecisions(projectId)
    .filter((item) => older(item.createdAt, DECISION_OPEN_MS, now))
    .map((item) =>
      finding({
        kind: "decision_open",
        targetType: "decision",
        targetId: item.id,
        state: "open",
        // No title: it can quote members-only or held-back text, and administrators who are not members read the digest.
        title: `A decision has been open for over a day (${item.id})`,
        cause: "Only a person can answer it, and nobody has.",
        recommendation: "Answer it in the decision list."
      })
    );
}

export interface Detection {
  findings: Finding[];
  dispatch?: TeamManagerState["dispatch"];
}

export function detectStuck(projectId: string, previous: Pick<TeamManagerState, "dispatch">, now: Date = new Date()): Detection {
  const sessions = listSessionsForProject(projectId);
  const tasks = listImprovementTasks("all").filter((task) => improvementTaskProjectId(task) === projectId);
  const dispatch = dispatchFinding(projectId, sessions, previous.dispatch, now);
  return {
    findings: [
      ...sessionFindings(projectId, sessions, now).map(withoutHeldText),
      ...taskFindings(projectId, tasks).map(withoutHeldText),
      ...workflowFindings(projectId, now),
      ...(dispatch.finding ? [dispatch.finding] : []),
      ...decisionFindings(projectId, now)
    ],
    dispatch: dispatch.observed
  };
}
