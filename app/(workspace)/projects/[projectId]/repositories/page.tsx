import Link from "next/link";
import { notFound } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { getProjectById, listServiceRepositories } from "@/lib/mock-db";

export default async function ProjectRepositoriesPage({
  params
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const repositories = listServiceRepositories(projectId);
  if (!project) {
    notFound();
  }

  return (
    <section className="space-y-6">
      <div className="text-sm text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Repositories
      </div>
      <ProjectSubNav projectId={projectId} active="repositories" />
      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        <h1 className="text-2xl font-bold">Repositories</h1>
        <ul className="mt-4 space-y-3">
          {repositories.map((repo) => (
            <li key={repo.id} className="rounded-md border border-slate-200 bg-slate-50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Link href={`/projects/${projectId}/repositories/${repo.id}`} className="text-lg font-semibold">
                  {repo.name}
                </Link>
                <span
                  className={`rounded-full px-3 py-1 text-xs font-semibold uppercase ${
                    repo.status === "active" ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"
                  }`}
                >
                  {repo.status}
                </span>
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
