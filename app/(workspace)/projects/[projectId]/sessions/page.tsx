import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { SessionStatusBadge } from "@/components/status-badge";
import { requireProjectAccess } from "@/lib/access-control";
import { getAgentById, getProjectById, isProjectInitializationRequired, listAgents, listSessionsForProject } from "@/lib/mock-db";

async function applyFiltersAction(formData: FormData) {
  "use server";
  const projectId = String(formData.get("projectId") || "");
  const status = String(formData.get("status") || "all");
  const agentId = String(formData.get("agentId") || "all");
  redirect(`/projects/${projectId}/sessions?status=${status}&agentId=${agentId}`);
}

export default async function ProjectSessionsPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ status?: string; agentId?: string }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  if (!project) {
    notFound();
  }
  const paramsQuery = await searchParams;
  const allAgents = listAgents();
  const requiresInitialization = isProjectInitializationRequired(projectId);
  const statusFilter = paramsQuery.status ?? "all";
  const agentFilter = paramsQuery.agentId ?? "all";
  const sessions = listSessionsForProject(projectId).filter((session) => {
    const statusOk = statusFilter === "all" ? true : session.status === statusFilter;
    const agentOk = agentFilter === "all" ? true : session.agentId === agentFilter;
    return statusOk && agentOk;
  });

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

          <form action={applyFiltersAction} className="mb-4 grid gap-3 md:grid-cols-3">
            <input type="hidden" name="projectId" value={projectId} />
            <label className="text-xs uppercase tracking-wider text-accent">
              Status
              <select name="status" defaultValue={statusFilter} className="rf-input mt-2">
                <option value="all">All</option>
                <option value="executing">Executing</option>
                <option value="completed">Completed</option>
                <option value="failed">Failed</option>
                <option value="refining">Refining</option>
                <option value="approved">Approved</option>
              </select>
            </label>
            <label className="text-xs uppercase tracking-wider text-accent">
              Agent
              <select name="agentId" defaultValue={agentFilter} className="rf-input mt-2">
                <option value="all">All</option>
                {allAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="self-end">
              <button type="submit" className="rf-button-secondary">
                Apply Filters
              </button>
            </div>
          </form>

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
                {sessions.map((session) => {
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
                        <SessionStatusBadge status={session.status} />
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
        </div>
      )}
    </section>
  );
}
