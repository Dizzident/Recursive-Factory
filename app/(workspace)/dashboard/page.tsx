import Link from "next/link";

import { requireSessionUser } from "@/lib/auth";
import { listProjectsForUser, listRecentRunningSessionViews } from "@/lib/mock-db";

export default async function DashboardPage({
  searchParams
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await requireSessionUser();
  const projects = listProjectsForUser(user.id);
  const running = listRecentRunningSessionViews(user.id);
  const params = await searchParams;

  return (
    <section className="space-y-8">
      {params.error === "access_denied" ? (
        <p className="rounded-md border border-danger/20 bg-danger/10 px-3 py-2 text-sm text-danger">
          Access denied for that route.
        </p>
      ) : null}

      <div>
        <h1 className="text-3xl font-bold">Welcome back, {user.email}</h1>
        <p className="text-muted">Monitor active projects, sessions, and investigations.</p>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <article className="rounded-xl border border-slate-200 bg-panel p-5">
          <h2 className="text-sm font-medium text-muted">Active Projects</h2>
          <p className="mt-2 text-3xl font-bold">{projects.length}</p>
        </article>
        <article className="rounded-xl border border-slate-200 bg-panel p-5 md:col-span-2">
          <h2 className="text-sm font-medium text-muted">Running Sessions</h2>
          <ul className="mt-3 space-y-2 text-sm">
            {running.length ? (
              running.map((session) => (
                <li key={session.sessionId} className="flex items-center justify-between rounded-md bg-slate-50 px-3 py-2">
                  <Link href={`/projects/${session.projectId}`}>{session.projectName}</Link>
                  <span>{session.agentName}</span>
                  <span className="font-medium uppercase text-accent">{session.status}</span>
                </li>
              ))
            ) : (
              <li className="text-muted">No active sessions.</li>
            )}
          </ul>
        </article>
      </div>

      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        <h2 className="text-xl font-semibold">Recent Investigations</h2>
        <p className="mt-2 text-sm text-muted">Investigation history will appear here as users run deep-dive queries.</p>
      </div>

      <Link href="/projects" className="inline-flex rounded-md bg-accent px-4 py-2 font-medium text-white hover:opacity-90">
        Create New Project
      </Link>
    </section>
  );
}
