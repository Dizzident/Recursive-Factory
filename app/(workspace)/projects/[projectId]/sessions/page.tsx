import Link from "next/link";
import { notFound } from "next/navigation";

import { EmptyState } from "@/components/empty-state";
import { ListFilters, type RawParams } from "@/components/list-filters";
import { ListPager } from "@/components/list-pager";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { SessionStatusBadge } from "@/components/status-badge";
import { requireProjectAccess } from "@/lib/access-control";
import { filterNames, LIST_SPECS, parseListParams } from "@/lib/list-query";
import { requireSessionUser } from "@/lib/auth";
import { memberScope } from "@/lib/list-scope";
import { countSessions, getAgentById, getProjectById, isProjectInitializationRequired, listAgents, pageSessions } from "@/lib/mock-db";
import { CLOSED_LABEL, sessionStatusLabel } from "@/lib/session-status";
import { applyFiltersAction } from "./actions";

const STATUS_FILTER_VALUES = ["executing", "completed", "failed", "refining", "approved"] as const;

export default async function ProjectSessionsPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ status?: string; agentId?: string; type?: string; from?: string; to?: string; q?: string; cursor?: string; limit?: string }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const user = await requireSessionUser();
  const project = getProjectById(projectId);
  if (!project) {
    notFound();
  }
  const paramsQuery: RawParams = await searchParams;
  const allAgents = listAgents();
  const requiresInitialization = isProjectInitializationRequired(projectId);
  // The project is the route's, never a URL filter.
  const { filters, page: request } = parseListParams("sessions", paramsQuery);
  const scoped = { ...filters, projectId };
  const scope = memberScope(user);
  const page = pageSessions(scope, scoped, request);
  const total = countSessions(scope, scoped);
  // A projectId typed into the URL changes nothing (the route's project wins), so it is not a filter here.
  const filtering = filterNames(filters).some((name) => name !== "projectId");

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Sessions
      </div>

      <ProjectSubNav projectId={projectId} active="sessions" />

      {requiresInitialization ? (
        <div className="rf-panel p-8 text-center">
          <p className="text-xs uppercase tracking-wider text-accent">Project Setup Required</p>
          <h1 className="mt-3 text-3xl font-bold uppercase tracking-wider">Initialize This Project First</h1>
          <p className="mx-auto mt-3 max-w-2xl text-sm text-muted">
            This project only has a parent repository. Complete kickoff, accept a repository name, and generate starter files before creating
            sessions.
          </p>
          <div className="mt-7">
            <Link href={`/projects/${projectId}/initialize`} className="rf-button-critical">
              Initialize Project
            </Link>
          </div>
        </div>
      ) : (
        <div className="rf-panel p-6">
          <div className="mb-4 flex items-center justify-between">
            <h1 className="text-2xl font-bold uppercase tracking-wider">Sessions</h1>
            <Link href={`/projects/${projectId}/sessions/new`} className="rf-button-primary">
              Start New Session
            </Link>
          </div>

          <ListFilters
            action={applyFiltersAction}
            params={paramsQuery}
            hidden={{ projectId }}
            selects={[
              { name: "status", label: "Status", options: [...STATUS_FILTER_VALUES.map((status) => ({ value: status, label: sessionStatusLabel(status) })), { value: "closed", label: CLOSED_LABEL }] },
              { name: "agentId", label: "Agent", options: allAgents.map((agent) => ({ value: agent.id, label: agent.name })) },
              { name: "type", label: "Type", options: LIST_SPECS.sessions.types }
            ]}
          />
          <p className="mb-2 text-xs uppercase tracking-wider text-muted">{total} matching</p>

          {total === 0 ? (
            <EmptyState
              title={filtering ? "No Matching Sessions" : "No Sessions Yet"}
              description={filtering ? "Change or clear the filters." : "Start a new session to see it listed here."}
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[980px] text-left text-sm">
                <thead>
                  <tr className="border-b border-accent/30 text-muted">
                    <th className="px-2 py-2 font-medium">Session ID</th>
                    <th className="px-2 py-2 font-medium">Agent</th>
                    <th className="px-2 py-2 font-medium">Type</th>
                    <th className="px-2 py-2 font-medium">Status</th>
                    <th className="px-2 py-2 font-medium">Start Time</th>
                    <th className="px-2 py-2 font-medium">End Time</th>
                    <th className="px-2 py-2 font-medium">Initial Prompt</th>
                  </tr>
                </thead>
                <tbody>
                  {page.items.map((session) => {
                    const agent = getAgentById(session.agentId);
                    const endTime = session.status === "completed" || session.status === "failed" ? session.updatedAt : "In progress";
                    return (
                      <tr key={session.id} className="border-b border-neutral-900">
                        <td className="px-2 py-3">
                          <Link href={`/projects/${projectId}/sessions/${session.id}`} className="font-semibold hover:text-accent">
                            {session.id}
                          </Link>
                        </td>
                        <td className="px-2 py-3">{agent?.name ?? "Unknown Agent"}</td>
                        <td className="px-2 py-3">{session.type}</td>
                        <td className="px-2 py-3">
                          <SessionStatusBadge status={session.status} closedReason={session.closedReason} />
                        </td>
                        <td className="px-2 py-3">{new Date(session.createdAt).toLocaleString()}</td>
                        <td className="px-2 py-3">{endTime === "In progress" ? endTime : new Date(endTime).toLocaleString()}</td>
                        <td className="max-w-[320px] truncate px-2 py-3" title={session.initialPrompt}>
                          {session.initialPrompt}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <ListPager path={`/projects/${projectId}/sessions`} params={paramsQuery} page={page} />
        </div>
      )}
    </section>
  );
}
