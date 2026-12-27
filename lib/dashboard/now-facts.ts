/**
 * Reads, for the Dashboard's "What the app is doing now" panel, what each project the viewer belongs to is doing and why
 * waiting work waits. Read only: nothing here writes a record or changes when work starts, merges or is asked about.
 * Each project is read on its own, so one that cannot be read is said to be unreadable and the others still show.
 */
import { hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { getDispatchPause, getNewTaskHold, ownHold } from "@/lib/dispatch/pause";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { MAX_PAGE_SIZE } from "@/lib/list-query";
import type { ListScope } from "@/lib/list-scope";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  countAttentionItems,
  getPlaybook,
  improvementTaskProjectId,
  listPlaybookRunsActiveOrSince,
  listSessionsInIntegration,
  pageAttentionItems,
  pageImprovementTasks,
  pageInvestigations,
  pageSessions
} from "@/lib/mock-db";
import { batchesBeingPlanned, isSlotReserved, planWaitsForPerson } from "@/lib/parallel/capacity";
import type { ImprovementTask, PlaybookRun, Project, Session } from "@/lib/types";
import type { NowMerge, NowRun, ProjectNowFacts } from "@/lib/dashboard/now";

const logger = getLogger("dashboard-now");

export interface NowViewer {
  userId: string;
  /** Sessions, runs and investigations: the viewer's own projects (`memberScope`). */
  members: ListScope;
  /** Open questions: what "Needs your decision" lists for the viewer (`attentionScope`). */
  inbox: ListScope;
  /** Queued tasks: the improvement pipeline's scope (`pipelineScope`); tasks are counted only where it lets the viewer see them. */
  pipeline: ListScope;
}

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

function seesTasks(viewer: NowViewer, projectId: string): boolean {
  return viewer.pipeline.projectIds === null || viewer.pipeline.projectIds.includes(projectId);
}

/** What one task waits for, if it cannot be planned now for a reason of its own. */
function ownWait(projectId: string, task: ImprovementTask, now: Date): "date" | "declined" | "blocked" | undefined {
  const own = ownHold(projectId, task);
  if (own.holdUntil && own.holdUntil > now.toISOString()) return "date";
  if (task.dispatchState === "declined") return "declined";
  if (task.dispatchState === "blocked") return "blocked";
  return undefined;
}

export function readProjectNow(project: Pick<Project, "id" | "name">, viewer: NowViewer, now: Date = new Date()): ProjectNowFacts {
  const projectId = project.id;
  const member = viewer.members;
  const sessions = (status: "executing" | "approved" | "refining") => all((cursor) => pageSessions(member, { status, projectId }, { limit: MAX_PAGE_SIZE, cursor }));

  let working = 0;
  let interrupted = 0;
  let betweenTurns = 0;
  for (const session of sessions("executing")) {
    if (session.agentTurn?.state === "idle") betweenTurns += 1;
    else if (hasLiveRuntimeForAppSession(session.id)) working += 1;
    else interrupted += 1;
  }

  const refining = sessions("refining");
  const plansBeingWritten = batchesBeingPlanned(projectId) + refining.filter((session) => session.planJob?.state === "running").length;
  const plansWaitingToBeWritten = refining.filter((session) => session.planJob?.state === "queued").length;

  const startWaits = new Map<string, number>();
  for (const session of sessions("approved")) {
    if (!session.autoStart || isSlotReserved(session.id) || planWaitsForPerson(session)) continue;
    const reason = session.waitReason ?? "";
    startWaits.set(reason, (startWaits.get(reason) ?? 0) + 1);
  }

  const integrating = listSessionsInIntegration(projectId, ["merging", "queued", "awaiting_review", "escalated"]);
  const merging = integrating.filter((session) => session.integrationState!.status === "merging");
  const queued = integrating.filter((session) => session.integrationState!.status === "queued");
  const earliestMerge = merging.map((session) => session.integrationState!.updatedAt).sort()[0];
  const runs = listPlaybookRunsActiveOrSince(projectId, earliestMerge);
  const active = runs.filter((run) => run.status === "queued" || run.status === "running");
  const merges: NowMerge[] = merging.map((session) => {
    const started = session.integrationState!.updatedAt;
    // An owner's review of the merged result is a "review" run about this session, made after the merge started.
    const ofMerge = runs.filter((run) => run.owner?.kind === "review" && run.owner.sessionId === session.id && (run.createdAt ?? "") >= started);
    return {
      sessionId: session.id,
      title: firstLine(session),
      since: started,
      lastRecorded: latest(started, ...ofMerge.flatMap((run) => [run.startedAt, run.finishedAt])) ?? started,
      reviewers: ofMerge.filter((run) => run.status === "running").map((run) => getPlaybook(run.playbookId)?.name ?? "owner whose playbook was removed")
    };
  });

  const branch = getProjectIntegrationState(projectId);

  let tasks: ProjectNowFacts["tasks"];
  if (seesTasks(viewer, projectId)) {
    const list = all((cursor) => pageImprovementTasks(viewer.pipeline, { status: "queued", projectId }, { limit: MAX_PAGE_SIZE, cursor })).filter((task) => improvementTaskProjectId(task) === projectId);
    const dated = list.flatMap((task) => (ownWait(projectId, task, now) === "date" ? [ownHold(projectId, task).holdUntil!] : [])).sort();
    tasks = {
      queued: list.length,
      ownDate: { count: dated.length, first: dated[0] },
      declined: list.filter((task) => ownWait(projectId, task, now) === "declined").length,
      blocked: list.filter((task) => ownWait(projectId, task, now) === "blocked").length
    };
  }

  const questionScope = { status: "open", kind: "decision" as const, projectId };
  const questionTotal = countAttentionItems(viewer.inbox, questionScope);
  const questionTitles = questionTotal ? pageAttentionItems(viewer.inbox, questionScope, { limit: 3 }).items.map((item) => item.title) : [];

  const hold = getNewTaskHold(projectId);
  const pause = getDispatchPause(projectId);

  return {
    projectId,
    projectName: project.name,
    working,
    interrupted,
    betweenTurns,
    plansBeingWritten,
    plansWaitingToBeWritten,
    runs: active.map(toRun),
    merges,
    mergeQueue: { count: queued.length, firstSince: queued.map((session) => session.integrationState!.queuedAt).sort()[0] },
    mergeWaitsForPerson: integrating.filter((session) => session.integrationState!.status === "awaiting_review" || session.integrationState!.status === "escalated").length,
    mergeAttention: branch.status === "attention" && branch.note ? branch.note : undefined,
    hold: hold ? { since: hold.since, reason: hold.reason } : undefined,
    pause: pause ? { since: pause.since, reason: pause.reason } : undefined,
    tasks,
    startWaits: [...startWaits].map(([reason, count]) => ({ reason, count })),
    questions: { total: questionTotal, titles: questionTitles },
    investigations: all((cursor) => pageInvestigations(member, { status: "running", projectId }, { limit: MAX_PAGE_SIZE, cursor })).length
  };
}

/**
 * The queued tasks the Running Sessions card counts (the pipeline's scope), and how many of them cannot be planned now:
 * their project's tasks are on hold or its new work is paused (an unreadable switch counts as on), or the task waits for
 * a date of its own or for a person.
 */
export function countQueuedTasks(pipeline: ListScope, now: Date = new Date()): { queued: number; onHold: number } {
  const switches = new Map<string, boolean>();
  const held = (projectId: string) => {
    if (!switches.has(projectId)) switches.set(projectId, Boolean(getNewTaskHold(projectId) || getDispatchPause(projectId)));
    return switches.get(projectId)!;
  };
  let queued = 0;
  let onHold = 0;
  for (const task of all((cursor) => pageImprovementTasks(pipeline, { status: "queued" }, { limit: MAX_PAGE_SIZE, cursor }))) {
    queued += 1;
    const projectId = improvementTaskProjectId(task) ?? "";
    if (held(projectId) || ownWait(projectId, task, now)) onHold += 1;
  }
  return { queued, onHold };
}

/** Each project the viewer belongs to; one that cannot be read is marked so, and the others still show. */
export function readNow(projects: Array<Pick<Project, "id" | "name">>, viewer: NowViewer, now: Date = new Date()): ProjectNowFacts[] {
  return projects.map((project) => {
    try {
      return readProjectNow(project, viewer, now);
    } catch (error) {
      logger.error("dashboard now panel read failed", { userId: viewer.userId, projectId: project.id, error: serializeError(error) });
      return {
        projectId: project.id,
        projectName: project.name,
        readFailed: true,
        working: 0,
        interrupted: 0,
        betweenTurns: 0,
        plansBeingWritten: 0,
        plansWaitingToBeWritten: 0,
        runs: [],
        merges: [],
        mergeQueue: { count: 0 },
        mergeWaitsForPerson: 0,
        startWaits: [],
        questions: { total: 0, titles: [] },
        investigations: 0
      };
    }
  });
}
