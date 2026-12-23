import Link from "next/link";

import { PlaybookForm } from "@/components/playbook-form";
import { requireRole } from "@/lib/auth";
import { errorSentences } from "@/lib/error-messages";
import { listAgents, listAllProjects, listProjectsForUser } from "@/lib/mock-db";
import { createPlaybookAction } from "../actions";

export default async function NewPlaybookPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const user = await requireRole(["power_user", "admin"]);
  const params = await searchParams;
  const errors = errorSentences(params.error);
  const projects = user.role === "admin" ? listAllProjects() : listProjectsForUser(user.id);

  return (
    <section className="space-y-6">
      <div>
        <Link href="/playbooks" className="text-xs uppercase tracking-wider text-muted hover:text-accent">
          ← Playbooks
        </Link>
        <h1 className="text-2xl font-bold uppercase tracking-wider">New Playbook</h1>
      </div>
      {errors.length ? (
        <div role="alert" className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {errors.map((sentence) => (
            <p key={sentence}>{sentence}</p>
          ))}
        </div>
      ) : null}
      <div className="rf-panel p-6">
        <PlaybookForm action={createPlaybookAction} projects={projects} agents={listAgents().filter((agent) => agent.isActive)} submitLabel="Create playbook" />
      </div>
    </section>
  );
}
