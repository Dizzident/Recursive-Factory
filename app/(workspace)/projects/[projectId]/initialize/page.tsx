import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { completeProjectInitialization, getProjectById, submitProjectKickoff } from "@/lib/mock-db";
import { createGithubRepositoryRemote, deleteGithubRepositoryRemote } from "@/lib/github";

async function submitKickoffAction(formData: FormData) {
  "use server";

  const projectId = String(formData.get("projectId") || "");
  const prompt = String(formData.get("prompt") || "").trim();

  if (!projectId || !prompt) {
    redirect(`/projects/${projectId}/initialize?error=invalid_prompt`);
  }

  const user = await requireProjectAccess(projectId);
  const updated = submitProjectKickoff({
    projectId,
    userId: user.id,
    prompt
  });

  if (!updated) {
    redirect(`/projects/${projectId}/initialize?error=invalid_prompt`);
  }

  redirect(`/projects/${projectId}/initialize?phase=suggested`);
}

async function finalizeInitializationAction(formData: FormData) {
  "use server";

  const projectId = String(formData.get("projectId") || "");
  const repositoryName = String(formData.get("repositoryName") || "").trim();

  if (!projectId || !repositoryName) {
    redirect(`/projects/${projectId}/initialize?error=invalid_repository_name`);
  }

  const user = await requireProjectAccess(projectId);
  const completed = await completeProjectInitialization({
    projectId,
    userId: user.id,
    repositoryName,
    createRemoteRepository: createGithubRepositoryRemote,
    deleteRemoteRepository: deleteGithubRepositoryRemote
  });

  if (!completed.ok) {
    redirect(`/projects/${projectId}/initialize?error=${completed.error}`);
  }

  redirect(`/projects/${projectId}/initialize?phase=completed`);
}

export default async function ProjectInitializePage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{
    phase?: string;
    error?:
      | "invalid_prompt"
      | "invalid_repository_name"
      | "invalid_input"
      | "project_not_found"
      | "kickoff_missing"
      | "github_not_connected"
      | "repository_exists"
      | "github_api_failure"
      | "storage_failure"
      | "git_failure";
  }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const query = await searchParams;

  if (!project) {
    notFound();
  }

  const hasKickoffPrompt = Boolean(project.initializationPrompt);
  const isCompleted = Boolean(project.initializedAt && project.initializationRepositoryId);
  const suggestedRepositoryName = project.initializationSuggestedRepoName || "";

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Initialize
      </div>

      <ProjectSubNav projectId={projectId} active="overview" />

      <div className="rf-panel p-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold uppercase tracking-wider">Initialize Project</h1>
            <p className="mt-1 text-sm text-muted">Kick off the project, approve a repository name, and generate starter files.</p>
          </div>
          <Link href={`/projects/${projectId}`} className="rf-button-secondary">
            Go To Overview
          </Link>
        </div>

        {query.error === "invalid_prompt" ? (
          <p className="mb-4 border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">A kickoff prompt is required.</p>
        ) : null}
        {query.error === "invalid_repository_name" || query.error === "invalid_input" ? (
          <p className="mb-4 border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
            Enter a repository name to complete initialization.
          </p>
        ) : null}
        {query.error === "github_not_connected" ? (
          <p className="mb-4 border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
            GitHub authorization for this organization is required before creating the repository.
          </p>
        ) : null}
        {query.error === "repository_exists" ? (
          <p className="mb-4 border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
            A GitHub repository with this name already exists. Choose another name.
          </p>
        ) : null}
        {query.error === "github_api_failure" || query.error === "storage_failure" || query.error === "git_failure" ? (
          <p className="mb-4 border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
            Initialization failed while synchronizing repositories. Please retry.
          </p>
        ) : null}

        <div className="space-y-4 border border-border bg-black p-4">
          <div className="max-w-3xl border border-accent/60 bg-panel p-3">
            <p className="text-xs uppercase tracking-wider text-accent">Claude</p>
            <p className="mt-2 text-sm">Describe what you want to build. I&apos;ll suggest a repository name based on your prompt.</p>
          </div>

          {hasKickoffPrompt ? (
            <>
              <div className="ml-auto max-w-3xl border border-neutral-800 bg-neutral-950 p-3">
                <p className="text-xs uppercase tracking-wider text-success">You</p>
                <p className="mt-2 whitespace-pre-wrap text-sm">{project.initializationPrompt}</p>
              </div>
              <div className="max-w-3xl border border-accent/60 bg-panel p-3">
                <p className="text-xs uppercase tracking-wider text-accent">Claude</p>
                <p className="mt-2 text-sm">
                  I recommend creating repository <span className="font-semibold text-accent">{suggestedRepositoryName || "new-service"}</span>.
                  You can accept it or edit it before finishing initialization.
                </p>
              </div>
            </>
          ) : null}
        </div>

        {isCompleted ? (
          <div className="mt-5 space-y-3">
            <div className="border border-success bg-success/10 px-3 py-2 text-sm text-success">
              Initialization complete at {new Date(project.initializedAt || "").toLocaleString()}.
            </div>
            <p className="text-sm text-muted">
              Created repository: <span className="text-text">{project.initializationAcceptedRepoName}</span>. Mock files generated:
              `CLAUDE.md`, `AGENTS.md`, `implementation_plan.md`.
            </p>
            <div className="flex flex-wrap gap-3">
              <span className="inline-flex cursor-not-allowed items-center justify-center border border-success/50 bg-success/20 px-6 py-3 text-sm font-bold uppercase tracking-wider text-success/90 opacity-80">
                Project Already Kicked Off
              </span>
              <Link href={`/projects/${projectId}/repositories`} className="rf-button-secondary">
                View Repositories
              </Link>
            </div>
          </div>
        ) : hasKickoffPrompt ? (
          <form action={finalizeInitializationAction} className="mt-5 space-y-3">
            <input type="hidden" name="projectId" value={projectId} />
            <p className="text-sm text-muted">
              Confirm the repository name below, then use <span className="text-text">Kick Off Project</span> to complete initialization.
            </p>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Repository Name
              <input
                name="repositoryName"
                required
                defaultValue={suggestedRepositoryName}
                placeholder="service-repository-name"
                className="rf-input mt-2"
              />
            </label>
            <div className="flex flex-wrap gap-3">
              <button type="submit" className="rf-button-critical">
                Kick Off Project
              </button>
            </div>
          </form>
        ) : (
          <form action={submitKickoffAction} className="mt-5 space-y-3">
            <input type="hidden" name="projectId" value={projectId} />
            <label className="block text-xs uppercase tracking-wider text-accent">
              Kickoff Prompt
              <textarea
                name="prompt"
                required
                rows={6}
                placeholder="Describe the product, users, and expected outcomes."
                className="rf-input mt-2"
              />
            </label>
            <div className="flex flex-wrap gap-3">
              <button type="submit" className="rf-button-critical">
                Kick Off Project
              </button>
              <Link href={`/projects/${projectId}`} className="rf-button-secondary">
                Cancel
              </Link>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
