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
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          Access denied for that route.
        </p>
      ) : null}

      <div>
        <h1 className="text-3xl font-bold uppercase tracking-wider">WELCOME_BACK, COMMANDER.</h1>
        <p className="text-sm text-muted">System diagnostics nominal. Active agents ready for deployment.</p>
      </div>

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Active Projects</h2>
          <p className="mt-2 text-3xl font-bold text-text">{String(projects.length).padStart(3, "0")}</p>
        </article>
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Running Sessions</h2>
          <p className="mt-2 text-3xl font-bold text-success">{String(running.length).padStart(3, "0")}</p>
        </article>
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Pending Approvals</h2>
          <p className="mt-2 text-3xl font-bold text-warning">001</p>
        </article>
        <article className="rf-panel rf-clip p-5">
          <h2 className="text-xs uppercase tracking-wider text-muted">Operator</h2>
          <p className="mt-2 truncate text-base font-semibold text-accent">{user.email}</p>
        </article>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="rf-panel rf-clip p-6 lg:col-span-2">
          <div className="mb-5 flex items-center justify-between">
            <h2 className="text-lg uppercase tracking-wider text-accent">Active Sessions</h2>
            <Link href="/projects" className="text-xs uppercase tracking-wider text-muted hover:text-accent">
              View All
            </Link>
          </div>
          <ul className="space-y-2 text-sm">
            {running.length ? (
              running.map((session) => (
                <li key={session.sessionId} className="flex items-center justify-between border-b border-neutral-900 px-2 py-3">
                  <div>
                    <p className="font-semibold text-text">
                      <Link href={`/projects/${session.projectId}`}>{session.projectName}</Link>
                    </p>
                    <p className="text-xs text-muted">{session.agentName}</p>
                  </div>
                  <span className="text-xs uppercase text-success">{session.status}</span>
                </li>
              ))
            ) : (
              <li className="text-muted">No active sessions.</li>
            )}
          </ul>
        </div>
        <div className="rf-panel rf-clip p-6">
          <h2 className="mb-4 text-lg uppercase tracking-wider text-accent">Quick Actions</h2>
          <div className="space-y-3">
            <Link href="/projects" className="rf-button-primary w-full">
              New Project
            </Link>
            <Link href="/projects" className="rf-button-secondary w-full">
              Start Session
            </Link>
            <Link href="/investigations" className="rf-button-secondary w-full">
              Investigation
            </Link>
          </div>
        </div>
      </div>

      <div className="rf-panel rf-clip p-6">
        <h2 className="text-lg uppercase tracking-wider text-accent">Recent Investigations</h2>
        <p className="mt-2 text-sm text-muted">Investigation history appears here as users run deep-dive queries.</p>
      </div>
    </section>
  );
}
