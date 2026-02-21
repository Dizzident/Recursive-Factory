import Link from "next/link";
import { redirect } from "next/navigation";

import { requireSessionUser } from "@/lib/auth";
import { createProject, listProjectsForUser } from "@/lib/mock-db";

async function createProjectAction(formData: FormData) {
  "use server";

  const name = String(formData.get("name") || "").trim();
  const description = String(formData.get("description") || "").trim();
  const githubOrg = String(formData.get("githubOrg") || "").trim();
  const grant = formData.get("grant") === "on";
  const userId = String(formData.get("userId") || "").trim();

  if (!name || !description || !githubOrg || !grant || !userId) {
    redirect("/projects?error=invalid_project_input");
  }

  const project = createProject({ name, description, githubOrg, createdByUserId: userId });
  redirect(`/projects/${project.id}`);
}

export default async function ProjectsPage({
  searchParams
}: {
  searchParams: Promise<{ error?: string; modal?: "createProjectModal" }>;
}) {
  const user = await requireSessionUser();
  const projects = listProjectsForUser(user.id);
  const params = await searchParams;

  return (
    <section className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold uppercase tracking-wider">PROJECT_REGISTRY</h1>
          <p className="text-sm text-muted">Manage active development environments.</p>
        </div>
        <Link href="/projects?modal=createProjectModal" className="rf-button-primary">
          New Project
        </Link>
      </div>

      {params.error ? (
        <p className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
          Fill out all fields and grant repository permissions.
        </p>
      ) : null}

      <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3">
        {projects.map((project) => (
          <article key={project.id} className="rf-panel rf-clip relative p-6">
            <div className="mb-3 flex items-start justify-between">
              <span
                className={`px-2 py-1 text-[10px] font-bold uppercase ${
                  project.status === "active" ? "bg-success text-black" : "bg-warning text-black"
                }`}
              >
                {project.status}
              </span>
              <span className="text-xs text-muted">ID: {project.id}</span>
            </div>
            <h3 className="text-lg font-bold">
              <Link href={`/projects/${project.id}`} className="hover:text-accent">
                {project.name}
              </Link>
            </h3>
            <p className="mt-2 line-clamp-3 text-sm text-muted">{project.description}</p>
            <div className="mt-5 flex flex-wrap items-center gap-4 text-xs text-muted">
              <span>{new Date(project.lastActivityAt).toLocaleString()}</span>
              <a href={`https://github.com/${project.githubRepoName}`} target="_blank" rel="noreferrer" className="text-accent">
                Parent Repo
              </a>
            </div>
          </article>
        ))}
      </div>

      {params.modal === "createProjectModal" ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4">
          <form action={createProjectAction} className="rf-panel rf-clip w-full max-w-xl p-6">
            <div className="mb-5 flex items-center justify-between">
              <h2 className="text-lg uppercase tracking-wider text-accent">Initialize New Project</h2>
              <Link href="/projects" className="text-muted hover:text-accent">
                Close
              </Link>
            </div>
            <input type="hidden" name="userId" value={user.id} />
            <div className="space-y-4">
              <label className="block text-xs uppercase tracking-wider text-accent">
                Project Designation
                <input name="name" required className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Description
                <textarea name="description" required rows={4} className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                GitHub Organization
                <select name="githubOrg" required className="rf-input mt-2">
                  <option value="">Select organization</option>
                  <option value="recursive-factory">recursive-factory</option>
                  <option value="team-infra">team-infra</option>
                  <option value="platform-labs">platform-labs</option>
                </select>
              </label>
              <label className="flex items-center gap-2 text-xs text-text">
                <input type="checkbox" name="grant" required />
                Grant Recursive Factory write access to repositories
              </label>
              <div className="flex gap-2 pt-2">
                <Link href="/projects" className="rf-button-secondary flex-1">
                  Abort
                </Link>
                <button type="submit" className="rf-button-primary flex-1">
                  Initialize
                </button>
              </div>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}
