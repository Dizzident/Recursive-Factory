import Link from "next/link";
import { notFound } from "next/navigation";

import { RepositoryDeleteDialog } from "@/components/repository-delete-dialog";
import { requireProjectAccess } from "@/lib/access-control";
import { getParentRepositoryByProjectId, getProjectById, getProjectRepositoryById, listTouchpointsForRepository } from "@/lib/mock-db";

export default async function ServiceRepositoryDetailPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string; repoId: string }>;
  searchParams: Promise<{ tab?: "overview" | "sessions"; modal?: "deleteRepository" }>;
}) {
  const { projectId, repoId } = await params;
  const user = await requireProjectAccess(projectId);
  const query = await searchParams;
  const tab = query.tab ?? "overview";
  const project = getProjectById(projectId);
  const repository = getProjectRepositoryById(projectId, repoId);

  if (!project || !repository || repository.projectId !== projectId) {
    notFound();
  }

  const parentRepository = getParentRepositoryByProjectId(projectId);
  const touchpoints = listTouchpointsForRepository(repoId);
  const isParent = repository.repositoryType === "parent";
  const canDeleteRepository = user.role === "admin" && !isParent;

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
            <span className="bg-accent px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-black">{repository.repositoryType}</span>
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

        {tab === "overview" && isParent ? (
          <div className="mt-5 space-y-4">
            <div className="grid gap-3 md:grid-cols-3">
              <div className="border border-accent bg-black p-4">
                <p className="text-xs uppercase text-muted">Default branch</p>
                <p className="text-2xl font-semibold">{repository.defaultBranch}</p>
              </div>
              <div className="border border-accent bg-black p-4">
                <p className="text-xs uppercase text-muted">Submodules</p>
                <p className="text-2xl font-semibold">{parentRepository?.submodules.length ?? 0}</p>
              </div>
              <div className="border border-accent bg-black p-4">
                <p className="text-xs uppercase text-muted">Last updated</p>
                <p className="text-sm font-medium">{new Date(repository.updatedAt).toLocaleString()}</p>
              </div>
            </div>
            <article className="border border-neutral-900 bg-black p-4">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-accent">Submodule registry</h2>
              {parentRepository && parentRepository.submodules.length > 0 ? (
                <ul className="mt-3 space-y-2 text-sm">
                  {parentRepository.submodules.map((submodule) => (
                    <li key={submodule.serviceRepositoryId}>
                      <Link href={`/projects/${projectId}/repositories/${submodule.serviceRepositoryId}`} className="font-medium hover:text-accent">
                        {submodule.name}
                      </Link>{" "}
                      • {submodule.path}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-3 text-sm text-muted">No submodules registered yet.</p>
              )}
            </article>
            <article className="border border-neutral-900 bg-black p-4 text-sm">
              <h2 className="font-semibold uppercase tracking-wider text-accent">Guide files</h2>
              <p className="mt-2 text-muted">AGENTS.md and CLAUDE.md are synchronized for this parent repository.</p>
              <div className="mt-3 flex gap-2">
                <a href={`/api/projects/${projectId}/repositories/parent-guides`} className="rf-button-secondary">
                  View Guides JSON
                </a>
                <form action={`/api/projects/${projectId}/repositories/checkout`} method="post">
                  <button type="submit" className="rf-button-secondary">
                    Checkout Project
                  </button>
                </form>
              </div>
            </article>
          </div>
        ) : null}

        {tab === "overview" && !isParent ? (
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
            {isParent ? (
              <p className="text-sm text-muted">Session touchpoints are tracked for module repositories.</p>
            ) : touchpoints.length === 0 ? (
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

        {tab === "overview" ? (
          <div className="mt-6 border-t border-border pt-4">
            <p className="text-xs uppercase tracking-wider text-danger">Danger Zone</p>
            {canDeleteRepository ? (
              <>
                <p className="mt-1 text-xs text-muted">
                  Delete this child repository from Recursive Factory. Optionally remove the remote GitHub repository.
                </p>
                <Link
                  href={`/projects/${projectId}/repositories/${repoId}?tab=overview&modal=deleteRepository`}
                  className="mt-3 inline-flex border border-danger px-3 py-2 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black"
                >
                  Delete Repository
                </Link>
              </>
            ) : isParent && user.role === "admin" ? (
              <p className="mt-1 text-xs text-muted">
                Parent repository deletion is blocked in this flow. Delete child repositories from their detail pages.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {query.modal === "deleteRepository" && canDeleteRepository ? (
        <RepositoryDeleteDialog projectId={projectId} repositoryId={repoId} repositoryName={repository.name} />
      ) : null}
    </section>
  );
}
