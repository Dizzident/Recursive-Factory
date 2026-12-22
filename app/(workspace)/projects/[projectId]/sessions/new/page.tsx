import Link from "next/link";
import { redirect } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { requireSessionUser } from "@/lib/auth";
import { memberScope } from "@/lib/list-scope";
import { getProjectById, isProjectInitializationRequired, listAgents, listServiceRepositories, pageSessions } from "@/lib/mock-db";
import { sessionStatusLabel } from "@/lib/session-status";
import { startSessionAction } from "./actions";

export default async function SessionCreatorPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const user = await requireSessionUser();
  const project = getProjectById(projectId);
  const agents = listAgents().filter((a) => a.isActive);
  // The newest sessions can be linked (a capped page). Ids break ties by their number (s-10 is newer than s-9).
  const priorPage = pageSessions(memberScope(user), { projectId }, {});
  const priorSessions = [...priorPage.items].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id, "en", { numeric: true }));
  const repositories = listServiceRepositories(projectId);
  const query = await searchParams;

  if (!project) {
    redirect("/projects");
  }
  if (isProjectInitializationRequired(projectId)) {
    redirect(`/projects/${projectId}/initialize`);
  }

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / New Session
      </div>

      <ProjectSubNav projectId={projectId} active="sessions" />

      <div className="rf-panel p-6">
        <h1 className="text-3xl font-bold uppercase tracking-wider">Initialize New Session</h1>
        <p className="mt-1 text-sm text-muted">
          Select an agent, provide the desired outcome, and launch refinement mode.
        </p>

        {query.error ? (
          <p className="mt-4 border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
            Select an agent and provide a prompt before starting the session.
          </p>
        ) : null}

        <form action={startSessionAction} className="mt-6 space-y-5">
          <input type="hidden" name="projectId" value={projectId} />

          <label className="block text-xs uppercase tracking-wider text-accent">
            Agent Selection
            <select name="agentId" required className="rf-input mt-2">
              <option value="">Select an agent</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name} ({agent.version})
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs uppercase tracking-wider text-accent">
            Initial Prompt
            <textarea
              name="prompt"
              required
              rows={7}
              placeholder="Add a user authentication service"
              className="rf-input mt-2"
            />
          </label>

          <fieldset className="border border-accent p-4">
            <legend className="px-1 text-xs uppercase tracking-wider text-accent">Context</legend>
            <div className="space-y-4">
              <div className="space-y-2 text-sm text-text">
                <label className="flex items-center gap-2">
                  <input type="checkbox" name="includeParentRepositoryHistory" defaultChecked />
                  Include parent repository history
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" name="analyzeDependentServices" defaultChecked />
                  Analyze dependent services
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" name="fetchLatestDocumentation" />
                  Fetch latest documentation
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" name="enableExternalApiAccess" defaultChecked />
                  Enable external API access
                </label>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <p className="mb-2 text-xs uppercase tracking-wider text-muted">Link Previous Sessions</p>
                  <div className="max-h-36 space-y-2 overflow-y-auto border border-neutral-900 bg-black p-2 text-sm">
                    {priorSessions.length ? (
                      priorSessions.map((session) => (
                        <label key={session.id} className="flex items-center gap-2">
                          <input type="checkbox" name="linkedSessionIds" value={session.id} />
                          <span>{session.id}</span>
                          <span className="text-xs text-muted">({sessionStatusLabel(session.status)})</span>
                        </label>
                      ))
                    ) : (
                      <p className="text-xs text-muted">No prior sessions available.</p>
                    )}
                  </div>
                  {priorPage.nextCursor ? <p className="mt-1 text-xs text-muted">Only the {priorSessions.length} newest sessions can be linked.</p> : null}
                </div>
                <div>
                  <p className="mb-2 text-xs uppercase tracking-wider text-muted">Link Repositories</p>
                  <div className="max-h-36 space-y-2 overflow-y-auto border border-neutral-900 bg-black p-2 text-sm">
                    {repositories.length ? (
                      repositories.map((repository) => (
                        <label key={repository.id} className="flex items-center gap-2">
                          <input type="checkbox" name="linkedRepositoryIds" value={repository.id} />
                          <span>{repository.name}</span>
                        </label>
                      ))
                    ) : (
                      <p className="text-xs text-muted">No repositories available.</p>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </fieldset>

          <div className="flex gap-3">
            <Link href={`/projects/${projectId}`} className="rf-button-secondary">
              Cancel
            </Link>
            <button type="submit" className="rf-button-primary">
              Start Session
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
