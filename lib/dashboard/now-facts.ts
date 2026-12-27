/**
 * Reads, for the Dashboard's "What the app is doing now" panel, what each project the viewer belongs to is doing and why
 * waiting work waits. Read only: nothing here writes a record or changes when work starts, merges or is asked about.
 * Each project is read on its own, so one that cannot be read is said to be unreadable and the others still show.
 * Some of it is kept only in this process's memory (plans being written, checks running): after a restart it is empty,
 * and nothing is claimed for it.
 */
import { NOTHING_NEW_REASON, readMainMoveRecord } from "@/lib/auto-update/main-move";
import { getWaitingBatches, listBatchesBeingPlanned, SESSION_TASK_TYPES } from "@/lib/autonomy/dispatcher";
import { loadPolicy } from "@/lib/autonomy/policy-store";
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
  getImprovementTask,
  getPlaybook,
  getSessionById,
  hasProjectAccess,
  improvementTaskProjectId,
  listPlaybookRunsActiveOrSince,
  listSessionsAwaitingReflectionIn,
  listSessionsInIntegration,
  pageAttentionItems,
  pageImprovementTasks,
  pageInvestigations,
  pageSessions
} from "@/lib/mock-db";
import { carriesRefused, isUnchecked } from "@/lib/must-ask/hold-reasons";
import { readRefused } from "@/lib/must-ask/held-noes";
import { hasRequestedReverts, waitingWork } from "@/lib/must-ask/main-door";
import { isSlotReserved, planningSlotsHeld, planWaitsForPerson, slotReservedSince } from "@/lib/parallel/capacity";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import type { ImprovementTask, PlaybookRun, Project, Session } from "@/lib/types";
import type { NowHeldForDay, NowMainMove, NowMerge, NowPlan, NowRun, NowServerUpdate, NowStart, NowTakingOut, NowTasks, NowUsageLimit, ProjectNowFacts } from "@/lib/dashboard/now";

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
 * A task that gives an agent the undo of a change a person said no to: made with this review key by `handToAgent`
 * (lib/must-ask/main-door.ts), which counts it as the agent at work while it is queued or being worked on.
 */
const isUndoTask = (task: ImprovementTask) => task.sourceSessionId === "app" && (task.reviewKey ?? "").startsWith("main-door-undo:");

/**
 * The project's queued tasks, by why they wait. Read for every member, so "nothing is waiting" is never said while
 * tasks are queued; counts, titles and recorded reasons are shown only where the pipeline's scope lets the viewer see them.
 */
function readTasks(projectId: string, viewer: NowViewer, held: boolean, now: Date): NowTasks {
  // One project the viewer is a member of (the caller lists only those).
  const project: ListScope = { projectIds: [projectId], memberProjectIds: [projectId] };
  const visible = viewer.pipeline.projectIds === null || viewer.pipeline.projectIds.includes(projectId);
  const tasks: NowTasks = { visible, free: 0, switchHeld: 0, taken: 0, lost: 0, ownDate: { count: 0 }, declined: 0, blocked: 0, looksDone: 0, checkChanges: 0, recorded: [], undoTasks: [] };
  const dates: string[] = [];
  const free = new Set<string>();
  for (const task of all((cursor) => pageImprovementTasks(project, { status: "queued" }, { limit: MAX_PAGE_SIZE, cursor }))) {
    if (improvementTaskProjectId(task) !== projectId) continue;
    if (isUndoTask(task)) tasks.undoTasks!.push(task.createdAt);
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
    if (isUndoTask(task)) tasks.undoTasks!.push(task.createdAt);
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

/**
 * What `waitingWork` (lib/must-ask/main-door.ts) says of work whose undo, filed for a person's no, is not done yet. The
 * text is not exported there; tests/dashboard-now-page.test.tsx files such an undo and reads this line through the real
 * function, so a change of the words fails there.
 */
export const UNDO_OPEN_WHAT = "A person said no to this work, and the app is taking it out again.";

/** Work a person said no to that is being taken out again, by session, with the earliest time known for each. */
function readTakingOut(projectId: string): NowTakingOut | undefined {
  const refused = readRefused(projectId);
  const bySession = new Map<string, string | undefined>();
  for (const work of waitingWork(projectId)) {
    if (!work.no || !work.what.includes(UNDO_OPEN_WHAT)) continue;
    const refusal = refused.find((entry) => entry.sessionId === work.sessionId && entry.commit === work.commit);
    const at = refusal?.undoFiled?.at ?? refusal?.at;
    const before = bySession.get(work.sessionId);
    bySession.set(work.sessionId, before && (!at || before < at) ? before : at);
  }
  const undos = [...bySession].map(([sessionId, since]) => ({ sessionId, ...(since ? { since } : {}) }));
  // An undo that names no session: from the day's question, or of a merge the app kept after a stop. Only "some" is known.
  const other = !undos.length && hasRequestedReverts(projectId);
  return undos.length || other ? { undos, other } : undefined;
}

/** The last try at moving main, while the project's "Merging into main" rule is Automatically; a try that found nothing new says nothing. */
function readMainMove(projectId: string): NowMainMove | undefined {
  if (loadPolicy(projectId).rules.mergeToDefaultBranch !== "auto") return undefined;
  const record = readMainMoveRecord(projectId);
  if (record.phase !== "pushing" && record.phase !== "waiting" && record.phase !== "refused") return undefined;
  if (record.phase === "waiting" && record.reason === NOTHING_NEW_REASON) return undefined;
  return { phase: record.phase, ...(record.at ? { at: record.at } : {}), ...(record.reason ? { reason: record.reason } : {}) };
}

/**
 * The updater's outcomes after which it installs nothing until a person acts (each one's message on the project page,
 * `UPDATER_MESSAGES` in components/parallel-sessions-panel.tsx, tells the person who looks after the server to act).
 */
const UPDATE_NEEDS_PERSON: ReadonlySet<UpdaterOutcome> = new Set(["stopped_after_failures", "needs_person", "no_record", "hand_deploy_seen", "main_rewritten", "disk_low", "nothing_running", "switched_off"]);

/** The server's update state: the request to start nothing new for every project, and the factory's own report. */
function readServerUpdate(projectIds: readonly string[], now: Date): { quiescedUntil?: string; updater?: NowServerUpdate["updater"] } {
  const quiesce = readQuiesceRequest(now.getTime());
  let updater: NowServerUpdate["updater"];
  if (projectIds.includes(TEMPLATE_PROJECT_ID)) {
    const status = readUpdaterStatus(now.getTime());
    if (status.state === "report") {
      const { outcome, time } = status.report;
      if (status.stale) updater = { state: "stale", at: time };
      else if (outcome === "updating") updater = { state: "updating", at: time };
      else if (UPDATE_NEEDS_PERSON.has(outcome)) updater = { state: "needs_person", at: time };
    }
  }
  return { ...(quiesce ? { quiescedUntil: quiesce.until } : {}), ...(updater ? { updater } : {}) };
}

interface SharedReads {
  integrating: Session[];
  runs: PlaybookRun[];
  reflecting: Session[];
  usageLimit?: NowUsageLimit;
  serverUpdate: { quiescedUntil?: string; updater?: NowServerUpdate["updater"] };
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
  // The rest of the held work, each said once: waiting behind other work, held for the day's question, or held otherwise.
  const heldForDay: NowHeldForDay = { yes: [], unchecked: [], refused: [] };
  const behind = new Map<string, string[]>();
  const firstHeld: string[] = [];
  let waitsForPerson = 0;
  for (const session of settled) {
    const state = session.integrationState!;
    if (state.reacceptanceRequired) continue;
    const hold = state.status === "awaiting_review" && state.mustAskHeld && state.mustAskHeld.tree === state.heldTree ? state.mustAskHeld : undefined;
    if (state.status === "awaiting_review" && state.waitsFor) {
      behind.set(state.waitsFor.sessionId, [...(behind.get(state.waitsFor.sessionId) ?? []), session.id]);
    } else if (hold) {
      const kind = hold.effects.some(isUnchecked) ? "unchecked" : hold.effects.some(carriesRefused) ? "refused" : "yes";
      heldForDay[kind].push(session.id);
      if (state.heldSince?.first) firstHeld.push(state.heldSince.first);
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
  const takingOut = readTakingOut(projectId);
  const mainMove = readMainMove(projectId);
  const serverUpdate: NowServerUpdate = { ...(shared.serverUpdate.quiescedUntil ? { quiescedUntil: shared.serverUpdate.quiescedUntil } : {}), ...(projectId === TEMPLATE_PROJECT_ID && shared.serverUpdate.updater ? { updater: shared.serverUpdate.updater } : {}) };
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
    keptOutByChoice: keptOutSessions.filter((session) => session.integrationState!.personNo?.keepOut).length,
    heldForDay,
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
  let usageLimit: NowUsageLimit | undefined;
  let serverUpdate: SharedReads["serverUpdate"];
  try {
    runs = listPlaybookRunsActiveOrSince(projects.map((project) => project.id), earliestMerge);
    reflecting = listSessionsAwaitingReflectionIn(projects.map((project) => project.id));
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
      const shared = { integrating: sessions, runs: runs.filter((run) => run.projectId === project.id), reflecting: reflecting.filter((session) => session.projectId === project.id), usageLimit, serverUpdate };
      return readProject(project, viewer, now, shared);
    } catch (error) {
      return failed(project, error);
    }
  });
}
