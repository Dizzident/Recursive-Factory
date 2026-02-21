import Link from "next/link";
import { notFound } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { getProjectById, getServiceRepositoryById, listTouchpointsForRepository } from "@/lib/mock-db";

export default async function ServiceRepositoryDetailPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string; repoId: string }>;
  searchParams: Promise<{ tab?: "overview" | "sessions" }>;
}) {
  const { projectId, repoId } = await params;
  await requireProjectAccess(projectId);
  const tab = (await searchParams).tab ?? "overview";
  const project = getProjectById(projectId);
  const repository = getServiceRepositoryById(repoId);

  if (!project || !repository || repository.projectId !== projectId) {
    notFound();
  }

  const touchpoints = listTouchpointsForRepository(repoId);

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / <Link href={`/projects/${projectId}/repositories`}>Repositories</Link> / {repository.name}
      </div>

      <div className="rf-panel p-6">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h1 className="text-2xl font-bold uppercase tracking-wider">{repository.name}</h1>
            <p className="text-sm text-muted">{repository.description}</p>
          </div>
          <div className="flex items-center gap-3">
            <span
              className={`px-3 py-1 text-[10px] font-semibold uppercase tracking-wider ${
                repository.status === "active" ? "bg-success text-black" : "bg-warning text-black"
              }`}
            >
              {repository.status}
            </span>
            <a href={repository.githubUrl} target="_blank" rel="noreferrer" className="rf-button-secondary">
              Open GitHub
            </a>
          </div>
        </div>

        <div className="mt-5 flex gap-2 border border-accent p-2">
          <a
            href={`/projects/${projectId}/repositories/${repoId}?tab=overview`}
            className={`px-3 py-1.5 text-xs uppercase tracking-wider ${tab === "overview" ? "bg-accent text-black" : "hover:bg-panelSoft"}`}
          >
            Overview
          </a>
          <a
            href={`/projects/${projectId}/repositories/${repoId}?tab=sessions`}
            className={`px-3 py-1.5 text-xs uppercase tracking-wider ${tab === "sessions" ? "bg-accent text-black" : "hover:bg-panelSoft"}`}
          >
            Sessions
          </a>
        </div>

        {tab === "overview" ? (
          <div className="mt-5 grid gap-3 md:grid-cols-3">
            <div className="border border-accent bg-black p-4">
              <p className="text-xs uppercase text-muted">File count</p>
              <p className="text-2xl font-semibold">{repository.fileCount}</p>
            </div>
            <div className="border border-accent bg-black p-4">
              <p className="text-xs uppercase text-muted">Lines of code</p>
              <p className="text-2xl font-semibold">{repository.linesOfCode}</p>
            </div>
            <div className="border border-accent bg-black p-4">
              <p className="text-xs uppercase text-muted">Last commit</p>
              <p className="text-sm font-medium">{repository.lastCommit}</p>
            </div>
          </div>
        ) : null}

        {tab === "sessions" ? (
          <div className="mt-5 space-y-2">
            {touchpoints.length === 0 ? (
              <p className="text-sm text-muted">No session touchpoints for this repository yet.</p>
            ) : (
              touchpoints.map((touchpoint) => (
                <article key={touchpoint.id} className="border border-neutral-900 bg-black p-3 text-sm">
                  <p className="font-medium">
                    <Link href={`/projects/${projectId}/sessions/${touchpoint.sessionId}`}>{touchpoint.sessionId}</Link>
                  </p>
                  <p className="mt-1">{touchpoint.summary}</p>
                  <p className="mt-1 text-xs text-muted">{new Date(touchpoint.createdAt).toLocaleString()}</p>
                </article>
              ))
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
