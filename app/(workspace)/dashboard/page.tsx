import Link from "next/link";

import { LiveWorkflows } from "@/app/components/workflows/live-workflows";
import { AttentionPanel } from "@/components/attention-panel";
import { DecisionPanel } from "@/components/decision-panel";
import { requireSessionUser } from "@/lib/auth";
import { hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import {
  listAttentionItemsForUser,
  listImprovementTasks,
  listInvestigations,
  listProjectsForUser,
  listRecentRunningSessionViews,
  listSessionsForUserProjects
} from "@/lib/mock-db";
import { sessionStatusLabel } from "@/lib/session-status";
import { tokensForRuns } from "@/lib/workflows/view/model";
import { workflowSnapshot } from "@/lib/workflows/view/snapshot";

export default async function DashboardPage({
  searchParams
}: {
  searchParams: Promise<{ error?: string; decision?: string; decisionError?: string }>;
}) {
  const user = await requireSessionUser();
  const projects = listProjectsForUser(user.id);
  const params = await searchParams;
  // "Executing" is only real while a Claude process runs; after a restart the session is stalled until resumed.
  const running = listRecentRunningSessionViews(user.id).map((session) => ({
    ...session,
    stalled: session.status === "executing" && !hasLiveRuntimeForAppSession(session.sessionId)
  }));
  const liveCount = running.filter((session) => !session.stalled).length;
  const plansAwaitingApproval = listSessionsForUserProjects(user.id).filter((session) => session.status === "approved").length;
  const queuedImprovements = user.role === "admin" || user.role === "power_user" ? listImprovementTasks("queued").length : 0;
  const pendingApprovals = plansAwaitingApproval + queuedImprovements;
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const openItems = listAttentionItemsForUser(user.id, "open");
  const decisions = openItems.filter((item) => item.kind === "decision");
  const attentionItems = openItems.filter((item) => item.kind !== "decision");
  const recentInvestigations = listInvestigations({ projectIds: projects.map((project) => project.id) }).slice(0, 5);

  return (
    <section className="space-y-8">
      {params.error === "access_denied" ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          Access denied for that route.
        </p>
      ) : null}

      {params.decision ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">
          {params.decision === "already_answered" ? "That question was already answered." : "Thanks. Your answer was recorded and the work continues."}
        </p>
      ) : null}
      {params.decisionError ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          That answer could not be used ({params.decisionError.replace(/_/g, " ")}).
        </p>
      ) : null}

      <div>
        <h1 className="text-3xl font-bold uppercase tracking-wider">WELCOME_BACK, COMMANDER.</h1>
        <p className="text-sm text-muted">System diagnostics nominal. Active agents ready for deployment.</p>
      </div>

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Active Projects</h2>
          <p className="mt-2 text-3xl font-bold text-text">{String(projects.length).padStart(3, "0")}</p>
        </article>
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Running Sessions</h2>
          <p className="mt-2 text-3xl font-bold text-success">{String(liveCount).padStart(3, "0")}</p>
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

      <DecisionPanel items={decisions} projectNames={projectNames} />

      <AttentionPanel items={attentionItems} projectNames={projectNames} title="For your information" />

      {/* Only the signed-in user's projects: `projects` is listProjectsForUser, so no other run title or step shows here. */}
      {projects
        .map((project) => ({ project, snapshot: workflowSnapshot(project.id) }))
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
                      {session.agentName} · {session.sessionId}
                    </p>
                  </div>
                  {session.stalled ? (
                    <span className="text-xs uppercase text-warning" title="No Claude process is running for this session. The autopilot resumes it shortly; opening it also resumes it.">
                      Stalled
                    </span>
                  ) : (
                    <span className="text-xs uppercase text-success">{sessionStatusLabel(session.status === "pending" ? "pending_input" : session.status)}</span>
                  )}
                </li>
              ))
            ) : (
              <li className="text-muted">No active sessions.</li>
            )}
          </ul>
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
    </section>
  );
}
