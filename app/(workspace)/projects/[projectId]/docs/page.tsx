import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { EmptyState } from "@/components/empty-state";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { getDocumentationNode, getProjectById, listDocumentationNodes } from "@/lib/mock-db";

function renderMarkdown(content: string): ReactNode[] {
  return content.split("\n").map((line, index) => {
    if (line.startsWith("# ")) {
      return (
        <h1 key={index} className="mt-3 text-2xl font-bold">
          {line.slice(2)}
        </h1>
      );
    }
    if (line.startsWith("## ")) {
      return (
        <h2 key={index} className="mt-3 text-xl font-semibold">
          {line.slice(3)}
        </h2>
      );
    }
    if (line.startsWith("- ")) {
      return (
        <li key={index} className="ml-5 list-disc text-sm">
          {line.slice(2)}
        </li>
      );
    }
    if (line.trim().length === 0) {
      return <div key={index} className="h-2" />;
    }
    return (
      <p key={index} className="text-sm text-slate-700">
        {line}
      </p>
    );
  });
}

export default async function ProjectDocsPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ nodeId?: string }>;
}) {
  const { projectId } = await params;
  await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const nodes = listDocumentationNodes(projectId);
  const nodeId = (await searchParams).nodeId ?? nodes[0]?.id;
  const selectedNode = nodeId ? getDocumentationNode(nodeId) : undefined;

  if (!project) {
    notFound();
  }
  if (selectedNode && selectedNode.projectId !== projectId) {
    notFound();
  }

  return (
    <section className="space-y-6">
      <div className="text-sm text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project?.name ?? projectId}</Link> / Documentation
      </div>
      <ProjectSubNav projectId={projectId} active="docs" />
      <div className="grid gap-4 lg:grid-cols-[320px,1fr]">
        <aside className="rounded-xl border border-slate-200 bg-panel p-4">
          <h2 className="text-sm font-semibold uppercase text-muted">Documentation Tree</h2>
          <ul className="mt-3 space-y-2 text-sm">
            {nodes.map((node) => (
              <li key={node.id}>
                <a
                  href={`/projects/${projectId}/docs?nodeId=${node.id}`}
                  className={`block rounded-md px-3 py-2 ${
                    selectedNode?.id === node.id ? "bg-cyan-50 text-accent" : "bg-slate-50 hover:bg-slate-100"
                  }`}
                >
                  <p className="font-medium">{node.title}</p>
                  <p className="text-xs text-muted">{node.path}</p>
                </a>
              </li>
            ))}
          </ul>
        </aside>

        <article className="rounded-xl border border-slate-200 bg-panel p-6">
          {!selectedNode ? (
            <EmptyState title="No Documentation Nodes" description="No read-only documentation nodes are available for this project yet." />
          ) : (
            <>
              <p className="mb-2 text-sm text-muted">{selectedNode.path}</p>
              <div className="space-y-1">{renderMarkdown(selectedNode.content)}</div>
              <p className="mt-6 text-xs text-muted">Read-Only AI-generated node • Updated {new Date(selectedNode.updatedAt).toLocaleString()}</p>
            </>
          )}
        </article>
      </div>
    </section>
  );
}
