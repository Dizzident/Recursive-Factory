import Link from "next/link";
import { notFound } from "next/navigation";

import { AutopilotActivity } from "@/components/autopilot-activity";
import { CheckQueueButton } from "@/components/check-queue-button";
import { Dialog } from "@/components/dialog";
import { DispatcherStatusPanel } from "@/components/dispatcher-status-panel";
import { OwnersChatPanel } from "@/components/owners-chat";
import { OwnersPanel } from "@/components/owners-panel";
import { ParallelSessionsPanel } from "@/components/parallel-sessions-panel";
import { PausedConversationsBanner } from "@/components/paused-conversations-banner";
import { ProjectDeleteDialog } from "@/components/project-delete-dialog";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { listPausedConversations } from "@/lib/agent-host/paused";
import { memberScope } from "@/lib/list-scope";
import { canChangePolicy } from "@/lib/autonomy/policy-store";
import { buildDispatcherSummary } from "@/lib/dispatch/summary";
import {
  getProjectById,
  getProjectSettings,
  listAutopilotAudit,
  listUsers,
  isProjectInitializationRequired,
  listAgents,
  listDocumentationNodes,
  listRepositoriesForProject,
  countSessions,
  pageOwnersChat,
  pageSessions
} from "@/lib/mock-db";
import { parseListParams } from "@/lib/list-query";
import { listConsultableOwners, listConsults, listOwnerReviews } from "@/lib/playbooks/consult";
import { buildParallelSummary } from "@/lib/parallel/summary";
import { formatSessionSuccessRate, successRate as rateOf } from "@/lib/session-metrics";
import { sessionStatusLabel } from "@/lib/session-status";
import { checkQueueNowAction, updateProjectSettingsAction } from "./actions";

export default async function ProjectOverviewPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ modal?: string; saved?: string; error?: string; chat_cursor?: string; chat_limit?: string }>;
}) {
  const { projectId } = await params;
  const user = await requireProjectAccess(projectId);
  const query = await searchParams;
  const project = getProjectById(projectId);

  if (!project) {
    notFound();
  }

  const scope = memberScope(user);
  const sessionCount = countSessions(scope, { projectId });
  const sessionsOf = (status: "completed" | "failed" | "executing") => countSessions(scope, { projectId, status });
  const paused = await listPausedConversations(projectId);
  const successRate = rateOf(sessionsOf("completed"), sessionsOf("failed"));
  const repositories = listRepositoriesForProject(projectId);
  const recentSessions = pageSessions(scope, { projectId }, { limit: 5 }).items;
  const recentDocumentationNodes = listDocumentationNodes(projectId).slice(0, 5);
  const activeAgentCount = listAgents().filter((agent) => agent.isActive).length;
  const settings = getProjectSettings(projectId);
  const requiresInitialization = isProjectInitializationRequired(projectId);
  const audit = listAutopilotAudit(projectId, 15);
  const chat = pageOwnersChat(scope, projectId, parseListParams("ownersChat", query, "chat_").page);
  const userNames = new Map(listUsers().map((entry) => [entry.id, entry.username]));
  const checkButton = canChangePolicy(user, projectId) ? <CheckQueueButton projectId={projectId} action={checkQueueNowAction} /> : undefined;

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> / {project.name}
      </div>

      <ProjectSubNav projectId={projectId} active="overview" />

      <PausedConversationsBanner projectId={projectId} conversations={paused} refresh={paused.length > 0 || sessionsOf("executing") > 0} />

      {query.saved === "queue_check" ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Checking the queue now. Reload in a moment to see the result.</p> : null}
      {query.error === "check_queue_forbidden" ? <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Only administrators and this project&apos;s power users can check the queue.</p> : null}
      {query.saved === "chat" ? <p role="status" className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Message posted. The next owners&apos; review reads it.</p> : null}
      {query.error === "chat_empty" ? <p role="alert" className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Write a message first.</p> : null}
      {query.saved === "question" ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Question sent. The answer appears below when the owner has looked at the documents and the code.</p> : null}
      {query.error?.startsWith("ask_") ? <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">The question could not be sent ({query.error.slice(4).replace("_", " ")}).</p> : null}
      {query.saved === "settings" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Project settings saved.</p>
      ) : null}
      {query.saved === "claude_login" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">
          Claude login verified for this project user.
        </p>
      ) : null}
      {query.error === "invalid_settings" ? (
        <p className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">API key is required.</p>
      ) : null}
      {query.error === "claude_login_forbidden" ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          Admin or power user role is required to manage project Claude login.
        </p>
      ) : null}

      <div className="rf-panel p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="mb-2 flex items-center gap-2">
              <span className="bg-success px-2 py-1 text-[10px] font-bold uppercase text-black">Active</span>
              <span className="text-xs text-muted">ID: {project.id}</span>
            </div>
            <h1 className="text-4xl font-bold uppercase tracking-wider">{project.name}</h1>
            <p className="mt-2 max-w-2xl text-sm text-muted">{project.description}</p>
          </div>
          <Link href={`/projects/${projectId}?modal=settings`} className="rf-button-secondary">
            Project Settings
          </Link>
        </div>

        <div className="mt-6 grid gap-4 md:grid-cols-4">
          <div className="rf-panel p-4">
            <p className="text-[10px] uppercase tracking-wider text-muted">Repositories</p>
            <p className="text-2xl font-semibold">{repositories.length}</p>
          </div>
          <div className="rf-panel p-4">
            <p className="text-[10px] uppercase tracking-wider text-muted">Sessions</p>
            <p className="text-2xl font-semibold">{sessionCount}</p>
          </div>
          <div className="rf-panel p-4">
            <p className="text-[10px] uppercase tracking-wider text-muted">Agents</p>
            <p className="text-2xl font-semibold text-accent">{activeAgentCount}</p>
          </div>
          <div className="rf-panel p-4">
            <p className="text-[10px] uppercase tracking-wider text-muted">Success Rate</p>
            <p className={`text-2xl font-semibold ${successRate === null ? "text-muted" : "text-success"}`}>
              {formatSessionSuccessRate(successRate)}
            </p>
          </div>
        </div>

        <div className="mt-6 flex flex-wrap gap-3">
          {requiresInitialization ? (
            <Link href={`/projects/${projectId}/initialize`} className="rf-button-critical">
              Initialize Project
            </Link>
          ) : (
            <Link href={`/projects/${projectId}/sessions/new`} className="rf-button-primary">
              Start New Session
            </Link>
          )}
          {requiresInitialization ? (
            <span
              aria-disabled="true"
              className="inline-flex cursor-not-allowed items-center justify-center border border-accent/40 px-4 py-2 text-xs font-bold uppercase tracking-wider text-muted/80 opacity-60"
            >
              Start Investigation
            </span>
          ) : (
            <Link href={`/investigations?projectId=${encodeURIComponent(projectId)}`} className="rf-button-secondary">
              Start Investigation
            </Link>
          )}
        </div>
      </div>

      <DispatcherStatusPanel summary={buildDispatcherSummary(projectId)} checkButton={checkButton} />

      <ParallelSessionsPanel projectId={projectId} summary={buildParallelSummary(projectId)} />

      <OwnersPanel projectId={projectId} owners={listConsultableOwners(projectId)} consults={listConsults(projectId, 10)} decisions={listOwnerReviews(projectId, 10)} />

      <OwnersChatPanel projectId={projectId} page={chat} params={query} />

      <AutopilotActivity entries={audit} users={userNames} checkButton={checkButton} allHref={`/projects/${projectId}/autonomy#autopilot`} />

      <div className="grid gap-4 lg:grid-cols-2">
        <article className="rf-panel p-5">
          <h2 className="text-lg uppercase tracking-wider text-accent">Recent Sessions</h2>
          {requiresInitialization ? (
            <p className="mt-3 border border-warning bg-warning/10 px-3 py-3 text-sm text-warning">
              This project is new and requires the full initialization flow before sessions can start.
            </p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {recentSessions.length ? (
                recentSessions.map((session) => (
                  <li key={session.id} className="border border-neutral-900 bg-black px-3 py-2">
                    <Link href={`/projects/${projectId}/sessions/${session.id}`} className="font-medium">
                      {session.id}
                    </Link>{" "}
                    • {sessionStatusLabel(session.status)} • {session.initialPrompt}
                  </li>
                ))
              ) : (
                <li className="text-muted">No sessions yet.</li>
              )}
            </ul>
          )}
        </article>

        <article className="rf-panel p-5">
          <h2 className="text-lg uppercase tracking-wider text-accent">Recent Documentation Updates</h2>
          <ul className="mt-3 space-y-2 text-sm">
            {recentDocumentationNodes.length ? (
              recentDocumentationNodes.map((node) => (
                <li key={node.id} className="border border-neutral-900 bg-black px-3 py-2">
                  <Link href={`/projects/${projectId}/docs?nodeId=${node.id}`} className="font-medium">
                    {node.title}
                  </Link>{" "}
                  • {node.path}
                </li>
              ))
            ) : (
              <li className="text-muted">No documentation updates yet.</li>
            )}
          </ul>
        </article>
      </div>

      {query.modal === "settings" && settings ? (
        <Dialog
          labelledBy="project-settings-title"
          closeHref={`/projects/${projectId}`}
          className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4"
        >
          <form action={updateProjectSettingsAction} className="rf-panel rf-clip w-full max-w-xl p-6">
            <div className="mb-5 flex items-center justify-between">
              <h2 id="project-settings-title" className="text-lg uppercase tracking-wider text-accent">Project Settings</h2>
              <Link href={`/projects/${projectId}`} className="text-muted hover:text-accent">
                Close
              </Link>
            </div>
            <input type="hidden" name="projectId" value={projectId} />
            <div className="space-y-4">
              <label className="block text-xs uppercase tracking-wider text-accent">
                Project API Key
                <input name="apiKey" defaultValue={settings.apiKey} required className="rf-input mt-2" />
              </label>
              <label className="flex items-center gap-2 text-xs text-text">
                <input type="checkbox" name="docsSyncEnabled" defaultChecked={settings.docsSyncEnabled} />
                Enable documentation sync
              </label>
              <label className="flex items-center gap-2 text-xs text-text">
                <input type="checkbox" name="externalApiAccessEnabled" defaultChecked={settings.externalApiAccessEnabled} />
                Enable external API access
              </label>
              {user.role === "admin" || user.role === "power_user" ? (
                <Link href={`/projects/${projectId}/claude-login`} className="rf-button-secondary w-full text-center">
                  Sign In To Claude Max
                </Link>
              ) : null}
              <div className="flex gap-2 pt-2">
                <Link href={`/projects/${projectId}`} className="rf-button-secondary flex-1">
                  Cancel
                </Link>
                <button type="submit" className="rf-button-primary flex-1">
                  Save Settings
                </button>
              </div>
              <div className="border-t border-border pt-4">
                <p className="text-xs uppercase tracking-wider text-danger">Danger Zone</p>
                <p className="mt-1 text-xs text-muted">Delete this project and optionally remove all project repositories from GitHub.</p>
                <Link href={`/projects/${projectId}?modal=deleteProjectModal`} className="mt-3 inline-flex border border-danger px-3 py-2 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black">
                  Delete Project
                </Link>
              </div>
            </div>
          </form>
        </Dialog>
      ) : null}

      {query.modal === "deleteProjectModal" ? <ProjectDeleteDialog projectId={projectId} projectName={project.name} imported={project.repositorySource === "imported"} /> : null}
    </section>
  );
}
