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
      <div className="text-sm text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> / {project.name}
      </div>

      <ProjectSubNav projectId={projectId} active="overview" />

      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">{project.name}</h1>
            <p className="text-muted">{project.description}</p>
          </div>
          <button className="rounded-md border border-slate-300 px-3 py-2 text-sm">Project Settings</button>
        </div>

        <div className="mt-6 grid gap-4 md:grid-cols-3">
          <div className="rounded-md bg-slate-50 p-4">
            <p className="text-sm text-muted">Total Repositories</p>
            <p className="text-2xl font-semibold">3</p>
          </div>
          <div className="rounded-md bg-slate-50 p-4">
            <p className="text-sm text-muted">Total Sessions</p>
            <p className="text-2xl font-semibold">{recentSessions.length}</p>
          </div>
          <div className="rounded-md bg-slate-50 p-4">
            <p className="text-sm text-muted">Active Agents</p>
            <p className="text-2xl font-semibold">2</p>
          </div>
        </div>

        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            href={`/projects/${projectId}/sessions/new`}
            className="rounded-md bg-accent px-4 py-2 font-medium text-white hover:opacity-90"
          >
            Start New Session
          </Link>
          <Link
            href="/investigations"
            className="rounded-md border border-slate-300 px-4 py-2 font-medium hover:bg-slate-50"
          >
            Start Investigation
          </Link>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <article className="rounded-xl border border-slate-200 bg-panel p-5">
          <h2 className="text-lg font-semibold">Recent Sessions</h2>
          <ul className="mt-3 space-y-2 text-sm">
            {recentSessions.length ? (
              recentSessions.map((session) => (
                <li key={session.id} className="rounded-md bg-slate-50 px-3 py-2">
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

        <article className="rounded-xl border border-slate-200 bg-panel p-5">
          <h2 className="text-lg font-semibold">Recent Documentation Updates</h2>
          <p className="mt-3 text-sm text-muted">Generated docs updates will appear here once sessions complete.</p>
        </article>
      </div>
    </section>
  );
}
