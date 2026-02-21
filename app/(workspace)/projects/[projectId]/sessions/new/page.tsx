import Link from "next/link";
import { redirect } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { createSession, getProjectById, listAgents } from "@/lib/mock-db";

async function startSessionAction(formData: FormData) {
  "use server";

  const projectId = String(formData.get("projectId") || "");
  const userId = String(formData.get("userId") || "");
  const agentId = String(formData.get("agentId") || "");
  const prompt = String(formData.get("prompt") || "").trim();

  if (!projectId || !userId || !agentId || !prompt) {
    redirect(`/projects/${projectId}/sessions/new?error=invalid_input`);
  }

  const session = createSession({
    projectId,
    userId,
    agentId,
    initialPrompt: prompt
  });

  redirect(`/projects/${projectId}/sessions/${session.id}`);
}

export default async function SessionCreatorPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { projectId } = await params;
  const user = await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const agents = listAgents().filter((a) => a.isActive);
  const query = await searchParams;

  if (!project) {
    redirect("/projects");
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
          <input type="hidden" name="userId" value={user.id} />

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
            <p className="text-sm text-muted">Context linking to previous sessions and repositories will be expanded next.</p>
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
