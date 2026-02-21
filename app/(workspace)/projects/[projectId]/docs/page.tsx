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
        <li key={index} className="ml-5 list-disc text-sm text-muted">
          {line.slice(2)}
        </li>
      );
    }
    if (line.trim().length === 0) {
      return <div key={index} className="h-2" />;
    }
    return (
      <p key={index} className="text-sm text-muted">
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
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project?.name ?? projectId}</Link> / Documentation
      </div>
      <ProjectSubNav projectId={projectId} active="docs" />
      <div className="grid gap-4 lg:grid-cols-[320px,1fr]">
        <aside className="rf-panel p-4">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-accent">Documentation Tree</h2>
          <ul className="mt-3 space-y-2 text-sm">
            {nodes.map((node) => (
              <li key={node.id}>
                <a
                  href={`/projects/${projectId}/docs?nodeId=${node.id}`}
                  className={`block px-3 py-2 ${
                    selectedNode?.id === node.id ? "border border-accent bg-black text-accent" : "border border-neutral-900 bg-black hover:border-accent"
                  }`}
                >
                  <p className="font-medium">{node.title}</p>
                  <p className="text-xs text-muted">{node.path}</p>
                </a>
              </li>
            ))}
          </ul>
        </aside>

        <article className="rf-panel p-6">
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
