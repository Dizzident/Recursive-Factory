import Link from "next/link";

import { AutoRefresh } from "@/components/auto-refresh";
import { FeedbackSlot } from "@/components/feedback-slot";
import { LiveWorkflows } from "@/app/components/workflows/live-workflows";
import { AttentionPanel } from "@/components/attention-panel";
import { DecisionPanel } from "@/components/decision-panel";
import { NowPanel } from "@/components/now-panel";
import { ListFilters, type RawParams } from "@/components/list-filters";
import { ListPager } from "@/components/list-pager";
import { requireSessionUser } from "@/lib/auth";
import { describeNow, mergeCardParts, taskCardParts } from "@/lib/dashboard/now";
import { countQueuedTasks, readNow } from "@/lib/dashboard/now-facts";
import { hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { LIST_SPECS, MAX_PAGE_SIZE, parseListParams } from "@/lib/list-query";
import type { ListFilters as Filters } from "@/lib/list-query";
import { attentionScope, memberScope, pipelineScope } from "@/lib/list-scope";
import {
  countAttentionItems,
  countSessions,
  listProjectsForUser,
  listRecentRunningSessionViews,
  pageAttentionItems,
  listOpenAppNotices,
  pageInvestigations,
  pageSessions
} from "@/lib/mock-db";
import { isRollup, rolledUpNotices } from "@/lib/notices/rollup";
import { noticeHints, reportedBy, userActionOf } from "@/lib/notices/user-list";
import { isSlotReserved, planWaitsForPerson } from "@/lib/parallel/capacity";
import { sessionStatusLabel, STOP_ALREADY_FAILED_OUTCOME, STOP_CLOSED_OUTCOME, STOP_COMPLETED_OUTCOME, STOPPED_OUTCOME } from "@/lib/session-status";
import { tokensForRuns } from "@/lib/workflows/view/model";
import { workflowSnapshot } from "@/lib/workflows/view/snapshot";

/** Why an answer was not taken, and what to do next, by the code `answerDecisionAction` puts in the address. */
const ANSWER_REFUSED: Record<string, string> = {
  not_found: "Your answer was not recorded: this question is gone. Reload the page to see the questions that are open.",
  forbidden: "Your answer was not recorded: your account may not give it. The question stays open. Ask an administrator of the project to answer it.",
  needs_person: "Your answer was not recorded: only a person can give it, and your account belongs to an AI. The question stays open. Ask a person on the project to answer it.",
  invalid_option: "Your answer was not recorded: it is not one of this question's answers. Reload the page and choose one that is listed.",
  text_required: "Your answer was not recorded: it needs a note. Write the note in the field beside the button and send it again."
};
const ANSWER_REFUSED_OTHER = "Your answer was not recorded. Reload the page and try again.";

export default async function DashboardPage({
  searchParams
}: {
  /** `dec_*` filters and pages the questions, `att_*` the information items. */
  searchParams: Promise<{ error?: string; decision?: string; decisionError?: string } & Record<string, string | undefined>>;
}) {
  const user = await requireSessionUser();
  const projects = listProjectsForUser(user.id);
  const params = await searchParams;
  // "Executing" is only real while a Claude process runs; after a restart the session is stalled until resumed.
  const running = listRecentRunningSessionViews(user.id).map((session) => ({
    ...session,
    stalled: session.status === "executing" && !hasLiveRuntimeForAppSession(session.sessionId)
  }));
  const scope = memberScope(user);
  // The list is a capped page; the counts cover every running session. Only the executing ones are read for "stalled".
  let stalledCount = 0;
  let cursor: string | undefined;
  do {
    const executing = pageSessions(scope, { status: "executing" }, { limit: MAX_PAGE_SIZE, cursor });
    stalledCount += executing.items.filter((session) => !hasLiveRuntimeForAppSession(session.id)).length;
    cursor = executing.nextCursor;
  } while (cursor);
  const runningCount = countSessions(scope, { status: "executing" });
  const liveCount = runningCount - stalledCount;
  // Approved plans that need no answer. One with an open plan question is on the card, so in neither group.
  let waitingToStart = 0;
  let toApprove = 0;
  cursor = undefined;
  do {
    const approved = pageSessions(scope, { status: "approved" }, { limit: MAX_PAGE_SIZE, cursor });
    for (const session of approved.items) {
      if (planWaitsForPerson(session)) continue;
      if (session.autoStart) waitingToStart += 1;
      // The autopilot saves its plans as approved before the owners have reviewed them: not ones to approve here.
      else if (!session.dispatchedTaskIds?.length && !isSlotReserved(session.id)) toApprove += 1;
    }
    cursor = approved.nextCursor;
  } while (cursor);
  const inbox = attentionScope(user);
  const now = new Date();
  // What each of the viewer's projects is doing, and why waiting work waits (lib/dashboard/now.ts).
  const nowFacts = readNow(projects, { userId: user.id, members: scope, inbox, pipeline: pipelineScope(user) }, now);
  const nowPanel = describeNow(nowFacts, now);
  // "On hold" where the task cannot be planned now; "queued" only for those that may start or are being planned.
  const queuedTasks = countQueuedTasks(pipelineScope(user), now);
  const otherWork = [
    // Judged as the panel judges them: a merge with no sign of progress for too long is not said to be going on.
    ...mergeCardParts(nowFacts.flatMap((facts) => facts.merges), now),
    ...taskCardParts(queuedTasks.queued, queuedTasks.onHold),
    waitingToStart ? `${waitingToStart} ${waitingToStart === 1 ? "plan" : "plans"} waiting to start` : "",
    toApprove ? `${toApprove} ${toApprove === 1 ? "plan" : "plans"} to approve in Sessions` : ""
  ].filter(Boolean).join(" · ");
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const rawQuery: RawParams = params;
  // The questions "Needs your decision" lists for this viewer, whatever that panel is filtered or paged to.
  const pendingApprovals = countAttentionItems(inbox, { status: "open", kind: "decision" });
  const panel = (prefix: "dec_" | "att_", kind: "decision" | "info", defaultLimit: number) => {
    const { filters, page: request } = parseListParams("attention", rawQuery, prefix);
    const where = { ...filters, status: "open", kind } as Filters & { kind: "decision" | "info" };
    return { page: pageAttentionItems(inbox, where, { ...request, limit: request.limit ?? defaultLimit }), total: countAttentionItems(inbox, where) };
  };
  const decisions = panel("dec_", "decision", 50);
  const information = panel("att_", "info", 10);
  const hints = new Map([...new Set(information.page.items.map((item) => item.projectId))].map((projectId) => [projectId, noticeHints(projectId)]));
  const notes = new Map(information.page.items.map((item) => [item.id, { reportedBy: reportedBy(item), sameAs: hints.get(item.projectId)?.get(item.id), lists: isRollup(item) ? rolledUpNotices(item).map(({ id, title, severity }) => ({ id, title, severity })) : undefined }]));
  // The app's own notices only, on their own and never cut, so nothing an agent reports can push one out of view.
  const userOnly = listOpenAppNotices(inbox).filter((item) => userActionOf(item) !== undefined);
  const userNotes = new Map(userOnly.map((item) => [item.id, { userAction: userActionOf(item) }]));
  const projectOptions = projects.map((project) => ({ value: project.id, label: project.name }));
  const panelControls = (prefix: "dec_" | "att_", anchor: string, page: { items: unknown[]; nextCursor?: string; prevCursor?: string }) => ({
    filters: (
      <ListFilters
        action="/dashboard"
        params={rawQuery}
        prefix={prefix}
        selects={[
          { name: "projectId", label: "Project", options: projectOptions },
          { name: "type", label: "Severity", options: LIST_SPECS.attention.types }
        ]}
      />
    ),
    pager: <ListPager path="/dashboard" params={rawQuery} page={page} prefix={prefix} hash={anchor} />
  });
  const recentInvestigations = pageInvestigations(scope, {}, { limit: 5 }).items;

  return (
    <section className="space-y-8">
      {params.error === "access_denied" ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          Access denied for that route.
        </p>
      ) : null}

      {params.decision === "unchanged" ? (
        <p role="status" className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
          Nothing was changed, because the situation is different now. The plan is still as it was.
        </p>
      ) : params.decision === "stop_already_failed" || params.decision === "stop_closed" ? (
        <p role="status" className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
          {params.decision === "stop_closed" ? STOP_CLOSED_OUTCOME : STOP_ALREADY_FAILED_OUTCOME}
        </p>
      ) : params.decision === "stop_completed" ? (
        <p role="status" className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
          {STOP_COMPLETED_OUTCOME}
        </p>
      ) : params.decision === "not_finished" || params.decision === "continue_failed" ? (
        <p role="alert" className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {params.decision === "not_finished" ? "Your answer is saved, but the app could not finish carrying it out. It will ask you again." : "Your answer is saved, but the app could not finish carrying it out."}
        </p>
      ) : params.decision === "stopped" ? (
        <p role="status" className="border border-success bg-success/10 px-3 py-2 text-sm text-success">
          {STOPPED_OUTCOME}
        </p>
      ) : params.decision ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">
          {params.decision === "already_answered"
            ? "That question was already answered."
            : params.decision === "answered_waits"
              ? "Thanks. Your answer was recorded. The work starts when new work is no longer paused and new tasks are no longer on hold for the project."
              : "Thanks. Your answer was recorded and the work continues."}
        </p>
      ) : null}
      {params.decisionError ? (
        <p role="alert" className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {Object.hasOwn(ANSWER_REFUSED, params.decisionError) ? ANSWER_REFUSED[params.decisionError] : ANSWER_REFUSED_OTHER}
        </p>
      ) : null}

      <div>
        <h1 className="text-3xl font-bold uppercase tracking-wider">WELCOME_BACK, COMMANDER.</h1>
      </div>

      {/* Holds, pauses and the time limits change no watched record, so the panel also refreshes on a timer, not while the tab is hidden. */}
      <AutoRefresh intervalMs={60_000} onlyWhenVisible />
      <NowPanel panel={nowPanel} showProjectNames={projects.length > 1} />

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Active Projects</h2>
          <p className="mt-2 text-3xl font-bold text-text">{String(projects.length).padStart(3, "0")}</p>
        </article>
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Running Sessions</h2>
          <p className="mt-2 text-3xl font-bold text-success">{String(liveCount).padStart(3, "0")}</p>
          {otherWork ? <p className="mt-1 text-xs text-muted">{otherWork}</p> : null}
        </article>
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Pending Approvals</h2>
          <p className="mt-2 text-3xl font-bold text-warning">{String(pendingApprovals).padStart(3, "0")}</p>
        </article>
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Operator</h2>
          <p className="mt-2 truncate text-base font-semibold text-accent">{user.email}</p>
        </article>
      </div>

      <DecisionPanel items={decisions.page.items} total={decisions.total} projectNames={projectNames} viewerId={user.id}>
        {panelControls("dec_", "#decisions", decisions.page)}
      </DecisionPanel>

      {userOnly.length ? <AttentionPanel id="only-you" items={userOnly} total={userOnly.length} projectNames={projectNames} title="Only you can do these" notes={userNotes} /> : null}

      <AttentionPanel items={information.page.items} total={information.total} projectNames={projectNames} title="For your information" notes={notes}>
        {panelControls("att_", "#attention", information.page)}
      </AttentionPanel>

      {/* Only the signed-in user's projects: `projects` is listProjectsForUser, so no other run title or step shows here. */}
      {projects
        .map((project) => ({ project, snapshot: workflowSnapshot(project.id, scope) }))
        .filter(({ snapshot }) => snapshot.workflows.some((workflow) => tokensForRuns(workflow.runs).length))
        .slice(0, 4)
        .map(({ project, snapshot }) => (
          <div key={project.id} className="rf-panel rf-clip p-6">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg uppercase tracking-wider text-accent">Factory floor · {project.name}</h2>
              <Link href={`/projects/${project.id}/workflows`} className="text-xs uppercase tracking-wider text-muted hover:text-accent">
                View All
              </Link>
            </div>
            <LiveWorkflows projectId={project.id} initial={snapshot} onlyActive />
          </div>
        ))}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="rf-panel rf-clip p-6 lg:col-span-2">
          <div className="mb-5 flex items-center justify-between">
            <h2 className="text-lg uppercase tracking-wider text-accent">Active Sessions</h2>
            <Link href="/projects" className="text-xs uppercase tracking-wider text-muted hover:text-accent">
              View All
            </Link>
          </div>
          <ul className="space-y-2 text-sm">
            {running.length ? (
              running.map((session) => (
                <li key={session.sessionId} className="flex items-center justify-between border-b border-neutral-900 px-2 py-3">
                  <div>
                    <p className="font-semibold text-text">
                      <Link href={`/projects/${session.projectId}/sessions/${session.sessionId}`}>{session.projectName}</Link>
                    </p>
                    <p className="text-xs text-muted">
                      {session.sessionId}
                    </p>
                  </div>
                  {session.stalled ? (
                    <span className="text-xs uppercase text-warning" title="No Claude process is running for this session. The autopilot resumes it shortly; opening it also resumes it.">
                      Stalled
                    </span>
                  ) : (
                    <span className="text-xs uppercase text-success">{sessionStatusLabel(session.status)}</span>
                  )}
                </li>
              ))
            ) : (
              <li className="text-muted">No session is running right now.{nowPanel.quiet ? "" : " What else is happening is listed under “What the app is doing now” above."}</li>
            )}
          </ul>
          {runningCount > running.length ? <p className="mt-3 text-xs text-muted">{runningCount - running.length} more running sessions are not listed here; each project&apos;s Sessions page lists them.</p> : null}
        </div>
        <div className="rf-panel rf-clip p-6">
          <h2 className="mb-4 text-lg uppercase tracking-wider text-accent">Quick Actions</h2>
          <div className="space-y-3">
            <Link href="/projects" className="rf-button-primary w-full">
              New Project
            </Link>
            <Link href="/projects" className="rf-button-secondary w-full">
              Start Session
            </Link>
            <Link href="/investigations" className="rf-button-secondary w-full">
              Investigation
            </Link>
          </div>
        </div>
      </div>

      <div className="rf-panel rf-clip p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-lg uppercase tracking-wider text-accent">Recent Investigations</h2>
          <Link href="/investigations" className="text-xs uppercase tracking-wider text-muted hover:text-accent">
            View All
          </Link>
        </div>
        {recentInvestigations.length ? (
          <ul className="mt-3 space-y-2 text-sm">
            {recentInvestigations.map((investigation) => (
              <li key={investigation.id} className="flex items-center justify-between gap-4 border-b border-neutral-900 px-2 py-2">
                <Link href={`/investigations?id=${encodeURIComponent(investigation.id)}`} className="truncate text-text hover:text-accent">
                  {investigation.query}
                </Link>
                <span className="shrink-0 text-xs uppercase text-muted">
                  {projectNames.get(investigation.projectId) ?? investigation.projectId} ·{" "}
                  <span className={investigation.status === "failed" ? "text-danger" : investigation.status === "running" ? "text-warning" : "text-success"}>
                    {investigation.status}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-muted">No investigations yet. Run one from the Investigation view.</p>
        )}
      </div>

      <FeedbackSlot subjectType="page" subjectId="/dashboard" pagePath="/dashboard" />
    </section>
  );
}
