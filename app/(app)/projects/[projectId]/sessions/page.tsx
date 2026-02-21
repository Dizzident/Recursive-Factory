import Link from "next/link";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { SessionStatusBadge } from "@/components/status-badge";
import { requireProjectAccess } from "@/lib/access-control";
import { getAgentById, getProjectById, listSessionsForProject } from "@/lib/mock-db";

export default async function ProjectSessionsPage({
  params
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const sessions = listSessionsForProject(projectId);

  return (
    <section className="space-y-6">
      <div className="text-sm text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project?.name ?? projectId}</Link> / Sessions
      </div>

      <ProjectSubNav projectId={projectId} active="sessions" />

      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        <div className="mb-4 flex items-center justify-between">
          <h1 className="text-2xl font-bold">Sessions</h1>
          <Link href={`/projects/${projectId}/sessions/new`} className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
            Start New Session
          </Link>
        </div>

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
