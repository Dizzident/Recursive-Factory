import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { SessionStatusBadge } from "@/components/status-badge";
import { requireProjectAccess } from "@/lib/access-control";
import { getAgentById, getProjectById, listAgents, listSessionsForProject } from "@/lib/mock-db";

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
  const statusFilter = paramsQuery.status ?? "all";
  const agentFilter = paramsQuery.agentId ?? "all";
  const sessions = listSessionsForProject(projectId).filter((session) => {
    const statusOk = statusFilter === "all" ? true : session.status === statusFilter;
    const agentOk = agentFilter === "all" ? true : session.agentId === agentFilter;
    return statusOk && agentOk;
  });

  return (
    <section className="space-y-6">
      <div className="text-sm text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Sessions
      </div>

      <ProjectSubNav projectId={projectId} active="sessions" />

      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        <div className="mb-4 flex items-center justify-between">
          <h1 className="text-2xl font-bold">Sessions</h1>
          <Link href={`/projects/${projectId}/sessions/new`} className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
            Start New Session
          </Link>
        </div>

        <form action={applyFiltersAction} className="mb-4 grid gap-3 md:grid-cols-3">
          <input type="hidden" name="projectId" value={projectId} />
          <label className="text-sm font-medium">
            Status
            <select name="status" defaultValue={statusFilter} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2">
              <option value="all">All</option>
              <option value="executing">Executing</option>
              <option value="completed">Completed</option>
              <option value="failed">Failed</option>
              <option value="refining">Refining</option>
              <option value="approved">Approved</option>
            </select>
          </label>
          <label className="text-sm font-medium">
            Agent
            <select name="agentId" defaultValue={agentFilter} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2">
              <option value="all">All</option>
              {allAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
          <div className="self-end">
            <button type="submit" className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50">
              Apply Filters
            </button>
          </div>
        </form>

        <ul className="space-y-2">
          {sessions.map((session) => {
            const agent = getAgentById(session.agentId);
            return (
              <li key={session.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-slate-50 px-3 py-3 text-sm">
                <div>
                  <Link href={`/projects/${projectId}/sessions/${session.id}`} className="font-semibold">
                    {session.id}
                  </Link>
                  <p className="text-muted">{agent?.name ?? "Unknown Agent"} • {session.initialPrompt}</p>
                </div>
                <SessionStatusBadge status={session.status} />
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
