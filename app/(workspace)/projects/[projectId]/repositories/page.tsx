import Link from "next/link";
import { notFound } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { getProjectById, listRepositoriesForProject } from "@/lib/mock-db";

export default async function ProjectRepositoriesPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ toast?: string }>;
}) {
  const { projectId } = await params;
  const query = await searchParams;
  await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const repositories = listRepositoriesForProject(projectId);
  if (!project) {
    notFound();
  }

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Repositories
      </div>
      <ProjectSubNav projectId={projectId} active="repositories" />
      <div className="rf-panel p-6">
        <h1 className="text-2xl font-bold uppercase tracking-wider">Repositories</h1>
        {query.toast === "repository_deleted" ? (
          <p className="mt-3 border border-success bg-success/10 px-3 py-2 text-sm text-success">Repository deleted.</p>
        ) : null}
        <ul className="mt-4 space-y-3">
          {repositories.map((repo) => (
            <li key={repo.id} className="rf-clip border border-accent bg-panelSoft p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Link href={`/projects/${projectId}/repositories/${repo.id}`} className="text-lg font-semibold hover:text-accent">
                  {repo.name}
                </Link>
                <div className="flex items-center gap-2">
                  <span className="bg-accent px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-black">{repo.repositoryType}</span>
                  <span
                    className={`px-3 py-1 text-[10px] font-semibold uppercase tracking-wider ${
                      repo.status === "active" ? "bg-success text-black" : "bg-warning text-black"
                    }`}
                  >
                    {repo.status}
                  </span>
                </div>
              </div>
              <p className="mt-1 text-sm text-muted">{repo.description}</p>
              <div className="mt-2 flex flex-wrap gap-4 text-sm">
                <a href={repo.githubUrl} target="_blank" rel="noreferrer" className="font-medium text-accent">
                  Open GitHub Repository
                </a>
                <span className="text-muted">Last updated: {new Date(repo.updatedAt).toLocaleString()}</span>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
