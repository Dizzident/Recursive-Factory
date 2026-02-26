import Link from "next/link";
import { redirect } from "next/navigation";

import { ClaudeAuthTerminal } from "@/app/components/claude-auth-terminal";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { canManageProjectClaudeLogin } from "@/lib/claude/claude-login-access";
import { getProjectById } from "@/lib/mock-db";

export default async function ProjectClaudeLoginPage({
  params
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  const user = await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  if (!project) {
    redirect("/projects?error=project_not_found");
  }

  if (!canManageProjectClaudeLogin(user)) {
    redirect(`/projects/${projectId}?error=claude_login_forbidden`);
  }

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Claude Login
      </div>

      <ProjectSubNav projectId={projectId} active="overview" />

      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold uppercase tracking-wider text-accent">Claude Max Sign-In Terminal</h1>
        <Link href={`/projects/${projectId}?modal=settings`} className="rf-button-secondary">
          Back To Settings
        </Link>
      </div>

      <ClaudeAuthTerminal projectId={projectId} />
    </section>
  );
}
