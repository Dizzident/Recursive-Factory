import Link from "next/link";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { getProjectById } from "@/lib/mock-db";

export default async function ProjectDocsPage({
  params
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const project = getProjectById(projectId);

  return (
    <section className="space-y-6">
      <div className="text-sm text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project?.name ?? projectId}</Link> / Documentation
      </div>
      <ProjectSubNav projectId={projectId} active="docs" />
      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        <h1 className="text-2xl font-bold">Documentation</h1>
        <p className="mt-2 text-sm text-muted">Read-only wiki browser is next in the implementation queue.</p>
      </div>
    </section>
  );
}
