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

        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-muted">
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
                  <tr key={session.id} className="border-b border-slate-100">
                    <td className="px-2 py-3">
                      <Link href={`/projects/${projectId}/sessions/${session.id}`} className="font-semibold">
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
    </section>
  );
}
