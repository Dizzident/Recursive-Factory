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
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await requireSessionUser();
  const projects = listProjectsForUser(user.id);
  const params = await searchParams;

  return (
    <section className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold">Projects</h1>
          <p className="text-muted">Create and manage parent repositories.</p>
        </div>
      </div>

      {params.error ? (
        <p className="rounded-md border border-warning/20 bg-warning/10 px-3 py-2 text-sm text-warning">
          Fill out all fields and grant repository permissions.
        </p>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[1.2fr,2fr]">
        <form action={createProjectAction} className="space-y-4 rounded-xl border border-slate-200 bg-panel p-5">
          <h2 className="text-lg font-semibold">Create New Project</h2>
          <input type="hidden" name="userId" value={user.id} />
          <label className="block text-sm font-medium">
            Project Name
            <input name="name" required className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
          </label>
          <label className="block text-sm font-medium">
            Description
            <textarea
              name="description"
              required
              rows={3}
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
            />
          </label>
          <label className="block text-sm font-medium">
            GitHub Organization
            <select name="githubOrg" required className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2">
              <option value="">Select organization</option>
              <option value="recursive-factory">recursive-factory</option>
              <option value="team-infra">team-infra</option>
              <option value="platform-labs">platform-labs</option>
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="grant" required />
            Grant Repository Permissions
          </label>
          <button type="submit" className="rounded-md bg-accent px-4 py-2 font-semibold text-white hover:opacity-90">
            Create Project
          </button>
        </form>

        <div className="space-y-3">
          {projects.map((project) => (
            <article key={project.id} className="rounded-xl border border-slate-200 bg-panel p-5">
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="text-xl font-semibold">
                    <Link href={`/projects/${project.id}`}>{project.name}</Link>
                  </h3>
                  <p className="mt-1 text-sm text-muted">{project.description}</p>
                </div>
                <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold uppercase text-emerald-700">
                  {project.status}
                </span>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-4 text-sm text-muted">
                <span>Last activity: {new Date(project.lastActivityAt).toLocaleString()}</span>
                <a
                  href={`https://github.com/${project.githubRepoName}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-accent"
                >
                  Parent Repo
                </a>
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
