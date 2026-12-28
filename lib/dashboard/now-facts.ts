/**
 * Reads, for the Dashboard's "What the app is doing now" panel, what each project the viewer belongs to is doing and why
 * waiting work waits. Read only: nothing here writes a record or changes when work starts, merges or is asked about.
 * Each project is read on its own, so one that cannot be read is said to be unreadable and the others still show.
 * Some of it is kept only in this process's memory (plans being written, checks running): after a restart it is empty,
 * and nothing is claimed for it.
 */
import { GITHUB_UNREADABLE_REASON, NO_GITHUB_CONNECTION_REASON, NOTHING_NEW_REASON, NOTHING_TAKES_IT_OUT_REASON, readMainMoveRecord } from "@/lib/auto-update/main-move";
import { getWaitingBatches, listBatchesBeingPlanned, SESSION_TASK_TYPES } from "@/lib/autonomy/dispatcher";
import { resolvePolicy } from "@/lib/autonomy/policy";
import { TRIES_BEFORE_NOTICE } from "@/lib/autonomy/publish-check";
import { runningChecks } from "@/lib/check-activity";
import { backgroundJobState } from "@/lib/claude/background-jobs";
import { hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { getDispatchPause, getNewTaskHold, ownHold } from "@/lib/dispatch/pause";
import { usageLimitedUntil, usageLimitUnreadable } from "@/lib/dispatch/usage-limit";
import { readQuiesceRequest } from "@/lib/host-updater/quiesce";
import { readUpdaterStatus } from "@/lib/host-updater/status";
import type { UpdaterOutcome } from "@/lib/host-updater/status";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { MAX_PAGE_SIZE } from "@/lib/list-query";
import type { ListScope } from "@/lib/list-scope";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  countAttentionItems,
  getAttentionItem,
  getImprovementTask,
  getInterventionPolicy,
  getPlaybook,
  getSessionById,
  hasProjectAccess,
  improvementTaskProjectId,
  listOpenNotices,
  listPlaybookRunsActiveOrSince,
  listSessionsAwaitingReflectionIn,
  listSessionsInIntegration,
  listSessionsWithHeldPushIn,
  listOpenPublishQuestionsIn,
  pageAttentionItems,
  pageImprovementTasks,
  pageInvestigations,
  pageSessions
} from "@/lib/mock-db";
import { carriesRefused, refusedCarried } from "@/lib/must-ask/hold-reasons";
import { readRefused } from "@/lib/must-ask/held-noes";
import type { RefusedCommit } from "@/lib/must-ask/held-noes";
import { heldMergesForDashboard, refusedByPerson, unfinishedAnswersForDashboard, undoRequestsForDashboard } from "@/lib/must-ask/main-door";
import { isSlotReserved, planningSlotsHeld, planWaitsForPerson, slotReservedSince } from "@/lib/parallel/capacity";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import type { AttentionItem, ImprovementTask, PlaybookRun, Project, Session } from "@/lib/types";
import type { NowHeldForDay, NowMainMove, NowMerge, NowPlan, NowPublishing, NowRun, NowServerUpdate, NowStart, NowTakingOut, NowTasks, NowUndoStage, NowUsageLimit, ProjectNowFacts } from "@/lib/dashboard/now";

const logger = getLogger("dashboard-now");

export interface NowViewer {
  userId: string;
  /** Sessions, runs and investigations: the viewer's own projects (`memberScope`). */
  members: ListScope;
  /** Open questions: what "Needs your decision" lists for the viewer (`attentionScope`). */
  inbox: ListScope;
  /** The improvement pipeline's scope (`pipelineScope`): task counts and titles are shown only where it lets the viewer see them. */
  pipeline: ListScope;
}

const SENT_BACK = ["conflict", "checks_failed", "changes_requested"] as const;
const INTEGRATING = ["merging", "queued", "awaiting_review", "escalated", ...SENT_BACK] as const;

/** Every page of a list, so a count is never cut at one page. */
function all<T>(read: (cursor: string | undefined) => { items: T[]; nextCursor?: string }): T[] {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = read(cursor);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

function firstLine(session: Pick<Session, "id" | "initialPrompt">): string {
  return ((session.initialPrompt ?? "").split("\n").find((line) => line.trim()) ?? session.id).replace(/^#+\s*/, "");
}

const latest = (...values: Array<string | undefined>) => values.filter((value): value is string => Boolean(value)).sort().at(-1);

function toRun(run: PlaybookRun): NowRun {
  const playbook = getPlaybook(run.playbookId);
  return {
    name: playbook?.name,
    ownerKind: run.owner?.kind,
    sessionId: run.owner?.sessionId,
    status: run.status as "queued" | "running",
    startedAt: run.startedAt,
    limitMinutes: playbook?.budget?.timeoutMinutes
  };
}

const isActive = (run: PlaybookRun) => run.status === "queued" || run.status === "running";

type TaskWait = "planning" | "checkChange" | "looksDone" | "switch" | "date" | "declined" | "blocked" | "free";
type OwnWait = "date" | "declined" | "blocked";

/**
 * Why a queued task is not being started, in this order: it is not a session task (playbook changes are handled apart),
 * it is being planned, it probably is done already (a person is asked), the project's hold or pause holds it, or a
 * reason of its own. The reason of its own is also returned for a task the switch holds, so the panel can say "of them
 * also". Only a "free" task may be planned now (`queuedTasksFor` in lib/autonomy/dispatcher.ts).
 */
function taskWait(projectId: string, task: ImprovementTask, switchOn: boolean, now: Date): { wait: TaskWait; own?: OwnWait; until?: string } {
  if (!SESSION_TASK_TYPES.has(task.type)) return { wait: "checkChange" };
  if (task.dispatchState === "planning" || task.dispatchSessionId) return { wait: "planning" };
  if (task.suspectedFixedByTaskId) return { wait: "looksDone" };
  const hold = ownHold(projectId, task);
  const dated = Boolean(hold.holdUntil && hold.holdUntil > now.toISOString());
  const own: OwnWait | undefined = dated ? "date" : task.dispatchState === "declined" ? "declined" : task.dispatchState === "blocked" ? "blocked" : undefined;
  return { wait: switchOn ? "switch" : (own ?? "free"), own, until: dated ? hold.holdUntil : undefined };
}

/** An unreadable switch counts as on (`getNewTaskHold` and `getDispatchPause` fail closed). */
const switchOn = (projectId: string) => Boolean(getNewTaskHold(projectId) || getDispatchPause(projectId));

/**
 * The queued tasks the Running Sessions card counts (the pipeline's scope), and how many of them are on hold: every one
 * except those that may start now and those being planned.
 */
export function countQueuedTasks(pipeline: ListScope, now: Date = new Date()): { queued: number; onHold: number } {
  const switches = new Map<string, boolean>();
  let queued = 0;
  let onHold = 0;
  for (const task of all((cursor) => pageImprovementTasks(pipeline, { status: "queued" }, { limit: MAX_PAGE_SIZE, cursor }))) {
    queued += 1;
    const projectId = improvementTaskProjectId(task) ?? "";
    if (!switches.has(projectId)) switches.set(projectId, switchOn(projectId));
    const { wait } = taskWait(projectId, task, switches.get(projectId)!, now);
    if (wait !== "free" && wait !== "planning") onHold += 1;
  }
  return { queued, onHold };
}

/**
 * Whether kept-out work was sent back while it held refused work and is done again as a new task without that part:
 * `redoWithout` (lib/must-ask/main-door.ts) closes its tasks as replaced by one whose review key is
 * `redo-without:<session>:<refused commit>`.
 */
function redoneWithoutRefused(session: Session): boolean {
  return (session.dispatchedTaskIds ?? []).some((id) => {
    const next = getImprovementTask(id)?.closedAsFixedByTaskId;
    const redo = next ? getImprovementTask(next) : undefined;
    // Only while that task is open: queued, or worked on in a session.
    return Boolean(redo && (redo.reviewKey ?? "").startsWith(`redo-without:${session.id}:`) && (redo.status === "queued" || redo.status === "testing"));
  });
}

/** A refusal that is done: the app's undo of it was found standing (`undoneBy`). */
const refusalDone = (refusal: RefusedCommit) => Boolean(refusal.undoneBy);

/**
 * A task that gives an agent the undo of a refused change: made by `handToAgent` (lib/must-ask/main-door.ts) with the review
 * key `main-door-undo:<question>:<group>:<try>`, where the question is the no's own or, for a no whose work is live already,
 * `person-no:<session>:<commit>`. Its refusal is found by its own group, so that a done refusal of another group of the
 * same answer does not hide it: by the undo request of that question and group (`noOf`), by the key's session and commit,
 * or by the work that group of the question held. Whether that no was a person's is taken from its refusal; one whose
 * refusal cannot be found is not said to be a person's. Nothing for a task whose refusal is done.
 */
function undoTaskOf(task: ImprovementTask, refused: readonly RefusedCommit[], requests: ReturnType<typeof undoRequestsForDashboard>): { since: string; byPerson: boolean } | undefined {
  const key = task.reviewKey ?? "";
  if (task.sourceSessionId !== "app" || !key.startsWith("main-door-undo:")) return undefined;
  const parts = key.slice("main-door-undo:".length).split(":");
  const question = parts.slice(0, -2).join(":");
  const group = Number(parts.at(-2));
  const work = (() => {
    const request = requests.find((entry) => entry.decisionId === question && entry.group === group && entry.noOf);
    if (request?.noOf) return request.noOf;
    const live = /^person-no:(.+):([0-9a-f]{40})$/.exec(question);
    if (live) return { sessionId: live[1]!, commit: live[2]! };
    const action = getAttentionItem(question)?.decision?.action;
    const held = action?.type === "record_only" && action.topic === "main_door" ? action.groups?.[group]?.held : undefined;
    return held ? { sessionId: held.sessionId, commit: held.commit } : undefined;
  })();
  // A held group without a commit: that session's refusal from this question.
  const refusal = work && refused.find((entry) => entry.sessionId === work.sessionId && (work.commit ? entry.commit === work.commit : entry.decisionId === question));
  if (refusal && refusalDone(refusal)) return undefined;
  return { since: task.createdAt, byPerson: refusal ? refusedByPerson(refusal) : false };
}

/**
 * The project's queued tasks, by why they wait. Read for every member, so "nothing is waiting" is never said while
 * tasks are queued; counts, titles and recorded reasons are shown only where the pipeline's scope lets the viewer see them.
 */
function readTasks(projectId: string, viewer: NowViewer, held: boolean, now: Date): NowTasks {
  // One project the viewer is a member of (the caller lists only those).
  const project: ListScope = { projectIds: [projectId], memberProjectIds: [projectId] };
  const visible = viewer.pipeline.projectIds === null || viewer.pipeline.projectIds.includes(projectId);
  const tasks: NowTasks = { visible, free: 0, switchHeld: 0, taken: 0, lost: 0, ownDate: { count: 0 }, declined: 0, blocked: 0, looksDone: 0, checkChanges: 0, recorded: [], undoTasks: [] };
  const refused = readRefused(projectId);
  let requests: ReturnType<typeof undoRequestsForDashboard> | undefined;
  const noteUndo = (task: ImprovementTask) => {
    if (!(task.reviewKey ?? "").startsWith("main-door-undo:")) return;
    const undo = undoTaskOf(task, refused, (requests ??= undoRequestsForDashboard(projectId)));
    if (undo) tasks.undoTasks!.push(undo);
  };
  const dates: string[] = [];
  const free = new Set<string>();
  for (const task of all((cursor) => pageImprovementTasks(project, { status: "queued" }, { limit: MAX_PAGE_SIZE, cursor }))) {
    if (improvementTaskProjectId(task) !== projectId) continue;
    noteUndo(task);
    const { wait, own, until } = taskWait(projectId, task, held, now);
    if (wait === "free") free.add(task.id);
    else if (wait === "switch") tasks.switchHeld += 1;
    else if (wait === "planning") tasks.taken += 1;
    else if (wait === "looksDone") tasks.looksDone += 1;
    else if (wait === "checkChange") tasks.checkChanges += 1;
    if (own === "date") dates.push(until!);
    if (own === "declined") tasks.declined += 1;
    if (own === "blocked") tasks.blocked += 1;
  }
  dates.sort();
  tasks.ownDate = { count: dates.length, first: dates[0] };
  // Worked on in a session: that session's own state is shown, unless its record is gone.
  for (const task of all((cursor) => pageImprovementTasks(project, { status: "testing" }, { limit: MAX_PAGE_SIZE, cursor }))) {
    if (improvementTaskProjectId(task) !== projectId) continue;
    noteUndo(task);
    if (!task.dispatchSessionId || !getSessionById(task.dispatchSessionId)) tasks.lost += 1;
  }
  tasks.free = free.size;
  // What the last pass recorded, only for batches with a task that still may start.
  if (visible && free.size) {
    tasks.recorded = getWaitingBatches(projectId)
      .filter((batch) => batch.taskIds.some((id) => free.has(id)))
      .map((batch) => ({ title: batch.title, reason: batch.reason }));
  }
  return tasks;
}

/**
 * Plans being written or revised now: batches the dispatcher plans outside its lock (named, with their session once it
 * exists, except while an owner's review of that plan runs, which has its own line), batches planned inside the lock
 * (they hold a planning slot only, so they are counted without a title) and sessions whose plan job runs.
 */
function plansBeingWritten(projectId: string, refining: Session[], runs: PlaybookRun[], showTitles: boolean): { plans: NowPlan[]; covered: Set<string> } {
  const reviewed = new Set(runs.filter((run) => run.status === "running" && run.owner?.kind === "plan_review" && run.owner.sessionId).map((run) => run.owner!.sessionId!));
  const batches = listBatchesBeingPlanned(projectId);
  const plans: NowPlan[] = [];
  // Sessions whose plan is already shown here or by its review: not said again to be unfinished.
  const covered = new Set(reviewed);
  // A batch's title is made of its tasks' titles: shown only to a viewer who may see the pipeline.
  const title = (batch: { title: string }) => (showTitles ? batch.title : "");
  for (const batch of batches) {
    if (!batch.sessionCreated) {
      plans.push({ title: title(batch) });
      continue;
    }
    const sessionId = batch.taskIds.map((id) => getImprovementTask(id)?.dispatchSessionId).find(Boolean);
    if (sessionId) covered.add(sessionId);
    // Once its agent is being started or runs, the plan is done: the start has its own line.
    const status = sessionId ? getSessionById(sessionId)?.status : undefined;
    if (sessionId && (isSlotReserved(sessionId) || (status !== undefined && status !== "approved" && status !== "refining"))) continue;
    if (!sessionId || !reviewed.has(sessionId)) plans.push({ title: title(batch), sessionId });
  }
  const unnamed = planningSlotsHeld(projectId) - batches.filter((batch) => !batch.sessionCreated).length;
  for (let index = 0; index < unnamed; index += 1) plans.push({ title: "" });
  for (const session of refining.filter((entry) => entry.planJob?.state === "running")) plans.push({ title: firstLine(session), sessionId: session.id });
  return { plans, covered };
}

/** Of several noes of one session, the stage shown: the one that needs a person first, then what waits longest. */
const STAGE_ORDER: Record<NowUndoStage["kind"], number> = { asked: 0, reask: 1, later: 2, answered: 3, checks: 4, app: 5 };

/**
 * Refused work being taken out again, from the undo requests waiting: by session, with the earliest time known for each
 * and whether every no behind it was a person's; and how many the app asked for itself or name no session. A refusal
 * that is done says nothing, nor one that is gone (a person's "Let the change in after all" ended it; the next run drops
 * its request).
 */

function readTakingOut(projectId: string, now: Date): NowTakingOut | undefined {
  const refused = readRefused(projectId);
  const bySession = new Map<string, { since?: string; byPerson: boolean; stage?: NowUndoStage }>();
  let appOwn = 0;
  let other = 0;
  for (const request of undoRequestsForDashboard(projectId, now)) {
    if (!request.noOf) {
      if (request.only) appOwn += 1;
      else other += 1;
      continue;
    }
    const { sessionId, commit } = request.noOf;
    const refusal = refused.find((entry) => entry.sessionId === sessionId && entry.commit === commit);
    if (!refusal || refusalDone(refusal)) continue;
    const at = refusal.undoFiled?.at ?? refusal.at;
    const before = bySession.get(sessionId);
    const since = [before?.since, at].filter((time): time is string => Boolean(time)).sort()[0];
    const stage = [before?.stage, request.stage].filter((one): one is NowUndoStage => Boolean(one)).sort((one, other) => STAGE_ORDER[one.kind] - STAGE_ORDER[other.kind])[0];
    bySession.set(sessionId, { ...(since ? { since } : {}), byPerson: (before?.byPerson ?? true) && refusedByPerson(refusal), ...(stage ? { stage } : {}) });
  }
  const undos = [...bySession].map(([sessionId, value]) => ({ sessionId, ...value }));
  return undos.length || appOwn || other ? { undos, appOwn, other } : undefined;
}

/** The last try at moving main, while the project's "Merging into main" rule is Automatically; a try that found nothing new says nothing. */
function readMainMove(projectId: string): NowMainMove | undefined {
  // Read without writing: a project with no stored policy has the default one, which asks a person (`ensureInterventionPolicy`).
  const policy = getInterventionPolicy(projectId);
  if (!policy || resolvePolicy(policy).rules.mergeToDefaultBranch !== "auto") return undefined;
  const record = readMainMoveRecord(projectId);
  if (record.phase !== "pushing" && record.phase !== "waiting" && record.phase !== "refused") return undefined;
  if (record.phase === "waiting" && record.reason === NOTHING_NEW_REASON) return undefined;
  const at = record.at ? { at: record.at } : {};
  if (record.phase === "refused") {
    // The notice the stop left (`refuse`, lib/auto-update/main-move.ts), to link to where the Dashboard shows it.
    const notice = listOpenNotices(projectId).find((item) => item.key === "main-move/refused");
    const linked = notice ? { noticeId: notice.id } : {};
    if (record.reason === NOTHING_TAKES_IT_OUT_REASON) return { phase: "refused", ...at, nothingTakesItOut: true, ...linked };
    return { phase: "refused", ...at, ...(record.reason ? { reason: record.reason } : {}), ...linked };
  }
  const notChecked = record.phase === "waiting" && (record.reason === NO_GITHUB_CONNECTION_REASON || (record.reason ?? "").startsWith(GITHUB_UNREADABLE_REASON));
  return { phase: record.phase, ...at, ...(record.reason ? { reason: record.reason } : {}), ...(notChecked ? { notChecked: true as const } : {}) };
}

/**
 * The updater's outcomes after which it installs nothing until a person acts (each one's message on the project page,
 * `UPDATER_MESSAGES` in components/parallel-sessions-panel.tsx, tells the person who looks after the server to act).
 */
const UPDATE_NEEDS_PERSON: ReadonlySet<UpdaterOutcome> = new Set(["stopped_after_failures", "needs_person", "no_record", "hand_deploy_seen", "main_rewritten", "disk_low", "nothing_running"]);

/** The server's update state: the request to start nothing new for every project, and the factory's own report. */
function readServerUpdate(projectIds: readonly string[], now: Date): NowServerUpdate {
  const quiesce = readQuiesceRequest(now.getTime());
  let updater: NowServerUpdate["updater"];
  if (projectIds.includes(TEMPLATE_PROJECT_ID)) {
    const status = readUpdaterStatus(now.getTime());
    if (status.state === "report") {
      const { outcome, time } = status.report;
      if (status.stale) updater = { state: "stale", at: time };
      else if (outcome === "updating") updater = { state: "updating", at: time };
      // Switched off on the server on purpose: a state to know of, not a fault.
      else if (outcome === "switched_off") updater = { state: "switched_off", at: time };
      else if (UPDATE_NEEDS_PERSON.has(outcome)) updater = { state: "needs_person", at: time };
    }
  }
  return { ...(quiesce ? { quiesced: true } : {}), ...(updater ? { updater } : {}) };
}

interface SharedReads {
  integrating: Session[];
  runs: PlaybookRun[];
  reflecting: Session[];
  /** Completed sessions whose push waits for the app's check or a person's yes (`listSessionsWithHeldPushIn`). */
  heldPushes: Session[];
  /** Their open questions before a push (`listOpenPublishQuestionsIn`). */
  publishQuestions: AttentionItem[];
  usageLimit?: NowUsageLimit;
  serverUpdate: NowServerUpdate;
}

/**
 * Completed work not on GitHub because its push waits, as the autopilot's pass sorts it (`retryRefusedPushes`,
 * lib/autonomy/publish-check.ts): only pushes someone asked for (`actorUserId`) are tried again there.
 */
function publishingOf(sessions: readonly Session[], questions: readonly AttentionItem[]): { publishing: NowPublishing } | undefined {
  const publishing: NowPublishing = { unchecked: [], cannotCheck: [], needsYes: [] };
  // The question for the commit the app checked, else the session's newest one still open.
  const questionOf = (session: Session) => {
    const mine = questions.filter((item) => item.decision?.action.type === "record_only" && item.decision.action.topic === "publish" && item.decision.action.sessionId === session.id);
    const exact = mine.filter((item) => item.decision!.action.type === "record_only" && item.decision!.action.topic === "publish" && item.decision!.action.commit === session.publishCheck?.commit);
    return (exact.length ? exact : mine).at(-1);
  };
  for (const session of sessions) {
    const push = session.branchPush;
    if (session.status !== "completed" || push?.status !== "skipped" || !push.actorUserId) continue;
    if (push.reason === "needs_yes") {
      const question = questionOf(session);
      publishing.needsYes.push({ sessionId: session.id, ...(question ? { decisionId: question.id } : {}) });
    }
    else if (push.reason === "unchecked") ((push.tries ?? 0) >= TRIES_BEFORE_NOTICE ? publishing.cannotCheck : publishing.unchecked).push(session.id);
  }
  return publishing.unchecked.length || publishing.cannotCheck.length || publishing.needsYes.length ? { publishing } : undefined;
}

function readProject(project: Pick<Project, "id" | "name">, viewer: NowViewer, now: Date, shared: SharedReads): ProjectNowFacts {
  const { integrating, runs } = shared;
  const projectId = project.id;
  const member = viewer.members;
  const sessions = (status: "executing" | "approved" | "refining") => all((cursor) => pageSessions(member, { status, projectId }, { limit: MAX_PAGE_SIZE, cursor }));

  let working = 0;
  const interrupted: string[] = [];
  const betweenTurns: string[] = [];
  const starting: NowStart[] = [];
  for (const session of sessions("executing")) {
    if (isSlotReserved(session.id)) starting.push({ sessionId: session.id, since: slotReservedSince(session.id) });
    else if (session.agentTurn?.state === "idle") betweenTurns.push(session.id);
    else if (hasLiveRuntimeForAppSession(session.id)) working += 1;
    // Marked as running before its first turn (a start in progress, or one cut off by a restart: the time limit tells).
    else if (!session.agentTurn) starting.push({ sessionId: session.id, since: session.updatedAt });
    else interrupted.push(session.id);
  }

  const refining = sessions("refining");
  const planJobActive = (session: Session) => session.planJob?.state === "running" || session.planJob?.state === "queued";

  // Approved plans that need no answer and are not starting now, split as the card splits them (dashboard/page.tsx).
  const startWaits = new Map<string, number>();
  let plansToApprove = 0;
  const savedPlans: string[] = [];
  for (const session of sessions("approved")) {
    if (isSlotReserved(session.id)) {
      starting.push({ sessionId: session.id, since: slotReservedSince(session.id) });
      continue;
    }
    if (planWaitsForPerson(session)) continue;
    if (session.autoStart) {
      const reason = session.waitReason ?? "";
      startWaits.set(reason, (startWaits.get(reason) ?? 0) + 1);
    } else if (!session.dispatchedTaskIds?.length) {
      plansToApprove += 1;
    } else if (!session.closedReason) {
      // The autopilot saves its plan as approved before the owners' review and a revision; a restart drops what ran them.
      savedPlans.push(session.id);
    }
  }

  const status = (session: Session) => session.integrationState!.status;
  const merging = integrating.filter((session) => status(session) === "merging");
  const queued = integrating.filter((session) => status(session) === "queued");
  // Held work counts as waiting only for a completed session (a running one is still being worked on). Work a person
  // must accept again is said apart: it is kept out, not merely waiting.
  const settled = integrating.filter((session) => session.status === "completed" && (status(session) === "awaiting_review" || status(session) === "escalated"));
  const sentBackIdle = integrating.filter((session) => session.status === "completed" && (SENT_BACK as readonly string[]).includes(status(session))).map((session) => session.id);
  const keptOutSessions = settled.filter((session) => session.integrationState!.reacceptanceRequired);
  const keptOut = keptOutSessions.length;
  // The rest of the held work, each said once: waiting behind other work, held for the day's question by the question's
  // own conditions (`heldMergesForDashboard`), an answer about it still to be carried out, or held otherwise.
  const heldForDay: NowHeldForDay = { yes: [], ownersWaiting: [], retrying: [], unchecked: [], refused: [], keptBefore: [], answered: [] };
  const refusedNow = readRefused(projectId);
  // Read the question's own sorting only where something is held for it.
  const anyHeld = settled.some((session) => session.integrationState!.mustAskHeld);
  const asked = new Map(anyHeld ? heldMergesForDashboard(projectId, now).map((entry) => [entry.sessionId, entry]) : []);
  const unfinished = new Set(unfinishedAnswersForDashboard(projectId).map((entry) => entry.sessionId));
  const behind = new Map<string, string[]>();
  const firstHeld: string[] = [];
  let waitsForPerson = 0;
  for (const session of settled) {
    const state = session.integrationState!;
    if (state.reacceptanceRequired) continue;
    const hold = state.status === "awaiting_review" && state.heldTree && state.mustAskHeld?.tree === state.heldTree && state.mustAskHeld.effects.length ? state.mustAskHeld : undefined;
    const entry = asked.get(session.id);
    if (state.status === "awaiting_review" && state.waitsFor) {
      behind.set(state.waitsFor.sessionId, [...(behind.get(state.waitsFor.sessionId) ?? []), session.id]);
    } else if (hold && unfinished.has(session.id)) {
      heldForDay.answered!.push(session.id);
    } else if (hold && !entry) {
      // Held for something the app could not check, fewer than UNCHECKED_ASK_AFTER times: not asked yet, tried again by itself.
      heldForDay.retrying!.push(session.id);
    } else if (hold && entry) {
      const carried = hold.effects.filter(carriesRefused).map((effect) => refusedCarried(effect));
      if (carried.length) {
        // "a person said no to" only where every no it carries is a person's (`refusedByPerson`).
        const byPerson = carried.every((found) => {
          const refusal = found && refusedNow.find((one) => one.sessionId === found.sessionId && one.commit === found.commit);
          return Boolean(refusal) && refusedByPerson(refusal as RefusedCommit);
        });
        (byPerson ? heldForDay.refused : heldForDay.keptBefore!).push(session.id);
      } else if (entry.unchecked) heldForDay.unchecked.push(session.id);
      else if (entry.waiting) heldForDay.ownersWaiting!.push(session.id);
      else {
        heldForDay.yes.push(session.id);
        if (state.heldSince?.first) firstHeld.push(state.heldSince.first);
      }
    } else {
      waitsForPerson += 1;
    }
  }
  heldForDay.firstSince = firstHeld.sort()[0];
  const checks = runningChecks(projectId);
  const merges: NowMerge[] = merging.map((session) => {
    const started = session.integrationState!.updatedAt;
    // An owner's review of the merged result is a "review" run about this session, made after the merge started.
    const ofMerge = runs.filter((run) => run.owner?.kind === "review" && run.owner.sessionId === session.id && (run.createdAt ?? "") >= started);
    return {
      sessionId: session.id,
      title: firstLine(session),
      since: started,
      lastRecorded: latest(started, ...ofMerge.flatMap((run) => [run.startedAt, run.finishedAt])) ?? started,
      reviewers: ofMerge.filter((run) => run.status === "running").map((run) => getPlaybook(run.playbookId)?.name ?? ""),
      checks: checks.filter((check) => check.of === "merge" && check.sessionId === session.id)
    };
  });
  const mergingIds = new Set(merging.map((session) => session.id));

  const branch = getProjectIntegrationState(projectId);
  const hold = getNewTaskHold(projectId);
  const pause = getDispatchPause(projectId);

  const questionScope = { status: "open", kind: "decision" as const, projectId };
  const questionTotal = countAttentionItems(viewer.inbox, questionScope);
  const questionTitles = questionTotal ? pageAttentionItems(viewer.inbox, questionScope, { limit: 3 }).items.map((item) => item.title) : [];

  const visible = viewer.pipeline.projectIds === null || viewer.pipeline.projectIds.includes(projectId);
  const written = plansBeingWritten(projectId, refining, runs, visible);
  const reflections = { running: [] as string[], queued: [] as string[], stale: [] as string[] };
  const takingOut = readTakingOut(projectId, now);
  const mainMove = readMainMove(projectId);
  const serverUpdate: NowServerUpdate = { ...(shared.serverUpdate.quiesced ? { quiesced: true } : {}), ...(projectId === TEMPLATE_PROJECT_ID && shared.serverUpdate.updater ? { updater: shared.serverUpdate.updater } : {}) };
  for (const session of shared.reflecting) {
    const job = backgroundJobState(`reflection:${session.id}`);
    reflections[job ?? "stale"].push(session.id);
  }

  return {
    projectId,
    projectName: project.name,
    working,
    interrupted,
    betweenTurns,
    starting,
    reflections,
    unfinishedPlans: savedPlans.filter((id) => !written.covered.has(id)),
    sentBackIdle,
    mayApprovePlans: hasProjectAccess(viewer.userId, projectId),
    usageLimit: shared.usageLimit,
    plansBeingWritten: written.plans,
    plansWaitingToBeWritten: refining.filter((session) => session.planJob?.state === "queued").length,
    plansToApprove,
    unapprovedPlans: refining.filter((session) => !planJobActive(session)).length,
    runs: runs.filter(isActive).map(toRun),
    checks: checks.filter((check) => !(check.of === "merge" && check.sessionId && mergingIds.has(check.sessionId))),
    merges,
    mergeQueue: { count: queued.length, firstSince: queued.map((session) => session.integrationState!.queuedAt).sort()[0] },
    mergeWaitsForPerson: waitsForPerson,
    keptOut,
    keptOutRedone: keptOutSessions.filter((session) => redoneWithoutRefused(session)).length,
    heldForDay,
    ...(publishingOf(shared.heldPushes, shared.publishQuestions) ?? {}),
    waitsBehind: [...behind].map(([sessionId, waiting]) => ({ sessionId, waiting })),
    ...(takingOut ? { takingOut } : {}),
    ...(mainMove ? { mainMove } : {}),
    serverUpdate,
    mergeAttention: branch.status === "attention" && branch.note ? branch.note : undefined,
    hold: hold ? { since: hold.since, reason: hold.reason } : undefined,
    pause: pause ? { since: pause.since, reason: pause.reason } : undefined,
    tasks: readTasks(projectId, viewer, Boolean(hold || pause), now),
    startWaits: [...startWaits].map(([reason, count]) => ({ reason, count })),
    questions: { total: questionTotal, titles: questionTitles },
    investigations: all((cursor) => pageInvestigations(member, { status: "running", projectId }, { limit: MAX_PAGE_SIZE, cursor })).length
  };
}

function unreadable(project: Pick<Project, "id" | "name">): ProjectNowFacts {
  return {
    projectId: project.id,
    projectName: project.name,
    readFailed: true,
    working: 0,
    interrupted: [],
    betweenTurns: [],
    plansBeingWritten: [],
    plansWaitingToBeWritten: 0,
    plansToApprove: 0,
    unapprovedPlans: 0,
    runs: [],
    checks: [],
    merges: [],
    mergeQueue: { count: 0 },
    mergeWaitsForPerson: 0,
    keptOut: 0,
    startWaits: [],
    questions: { total: 0, titles: [] },
    investigations: 0
  };
}

/**
 * Each project the viewer belongs to; one that cannot be read is marked so, and the others still show. The runs of all
 * of them, the reflections, the usage limit and the server's update state are read at once; if that fails, every project
 * is marked unreadable.
 */
export function readNow(projects: Array<Pick<Project, "id" | "name">>, viewer: NowViewer, now: Date = new Date()): ProjectNowFacts[] {
  const failed = (project: Pick<Project, "id" | "name">, error: unknown) => {
    logger.error("dashboard now panel read failed", { userId: viewer.userId, projectId: project.id, error: serializeError(error) });
    return unreadable(project);
  };
  const integrating = new Map<string, Session[] | { error: unknown }>();
  for (const project of projects) {
    try {
      integrating.set(project.id, listSessionsInIntegration(project.id, INTEGRATING));
    } catch (error) {
      integrating.set(project.id, { error });
    }
  }
  const earliestMerge = [...integrating.values()]
    .flatMap((value) => (Array.isArray(value) ? value : []))
    .filter((session) => session.integrationState!.status === "merging")
    .map((session) => session.integrationState!.updatedAt)
    .sort()[0];
  let runs: PlaybookRun[];
  let reflecting: Session[];
  let heldPushes: Session[];
  let publishQuestions: AttentionItem[];
  let usageLimit: NowUsageLimit | undefined;
  let serverUpdate: SharedReads["serverUpdate"];
  try {
    runs = listPlaybookRunsActiveOrSince(projects.map((project) => project.id), earliestMerge);
    reflecting = listSessionsAwaitingReflectionIn(projects.map((project) => project.id));
    heldPushes = listSessionsWithHeldPushIn(projects.map((project) => project.id));
    publishQuestions = heldPushes.some((session) => session.branchPush?.reason === "needs_yes") ? listOpenPublishQuestionsIn(projects.map((project) => project.id)) : [];
    serverUpdate = readServerUpdate(projects.map((project) => project.id), now);
    const until = usageLimitedUntil(now);
    usageLimit = until ? { until: until.toISOString() } : usageLimitUnreadable() ? { unreadable: true } : undefined;
  } catch (error) {
    return projects.map((project) => failed(project, error));
  }
  return projects.map((project) => {
    const sessions = integrating.get(project.id)!;
    if (!Array.isArray(sessions)) return failed(project, sessions.error);
    try {
      const shared = { integrating: sessions, runs: runs.filter((run) => run.projectId === project.id), reflecting: reflecting.filter((session) => session.projectId === project.id), heldPushes: heldPushes.filter((session) => session.projectId === project.id), publishQuestions: publishQuestions.filter((item) => item.projectId === project.id), usageLimit, serverUpdate };
      return readProject(project, viewer, now, shared);
    } catch (error) {
      return failed(project, error);
    }
  });
}
