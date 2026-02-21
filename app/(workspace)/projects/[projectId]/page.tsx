import Link from "next/link";
import { notFound } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { getProjectById, listSessionsForProject } from "@/lib/mock-db";

export default async function ProjectOverviewPage({
  params
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const project = getProjectById(projectId);

  if (!project) {
    notFound();
  }

  const recentSessions = listSessionsForProject(projectId).slice(0, 5);

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> / {project.name}
      </div>

      <ProjectSubNav projectId={projectId} active="overview" />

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
          <button className="rf-button-secondary">Project Settings</button>
        </div>

        <div className="mt-6 grid gap-4 md:grid-cols-4">
          <div className="rf-panel p-4">
            <p className="text-[10px] uppercase tracking-wider text-muted">Repositories</p>
            <p className="text-2xl font-semibold">3</p>
          </div>
          <div className="rf-panel p-4">
            <p className="text-[10px] uppercase tracking-wider text-muted">Sessions</p>
            <p className="text-2xl font-semibold">{recentSessions.length}</p>
          </div>
          <div className="rf-panel p-4">
            <p className="text-[10px] uppercase tracking-wider text-muted">Agents</p>
            <p className="text-2xl font-semibold text-accent">2</p>
          </div>
          <div className="rf-panel p-4">
            <p className="text-[10px] uppercase tracking-wider text-muted">Uptime</p>
            <p className="text-2xl font-semibold text-success">99.9%</p>
          </div>
        </div>

        <div className="mt-6 flex flex-wrap gap-3">
          <Link href={`/projects/${projectId}/sessions/new`} className="rf-button-primary">
            Start New Session
          </Link>
          <Link href="/investigations" className="rf-button-secondary">
            Start Investigation
          </Link>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <article className="rf-panel p-5">
          <h2 className="text-lg uppercase tracking-wider text-accent">Recent Sessions</h2>
          <ul className="mt-3 space-y-2 text-sm">
            {recentSessions.length ? (
              recentSessions.map((session) => (
                <li key={session.id} className="border border-neutral-900 bg-black px-3 py-2">
                  <Link href={`/projects/${projectId}/sessions/${session.id}`} className="font-medium">
                    {session.id}
                  </Link>{" "}
                  • {session.status} • {session.initialPrompt}
                </li>
              ))
            ) : (
              <li className="text-muted">No sessions yet.</li>
            )}
          </ul>
        </article>

        <article className="rf-panel p-5">
          <h2 className="text-lg uppercase tracking-wider text-accent">Recent Documentation Updates</h2>
          <p className="mt-3 text-sm text-muted">Generated docs updates will appear here once sessions complete.</p>
        </article>
      </div>
    </section>
  );
}
