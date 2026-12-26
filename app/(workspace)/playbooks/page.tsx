import Link from "next/link";

import { FeedbackSlot } from "@/components/feedback-slot";
import { EmptyState } from "@/components/empty-state";
import { PlaybookRunStatusBadge } from "@/components/playbook-status-badge";
import { requireRole } from "@/lib/auth";
import { describeEffort, describeModel } from "@/lib/claude/models";
import { errorSentences } from "@/lib/error-messages";
import { listAllProjects, listPlaybookSummaries, listProjectsForUser, seedPlaybookTemplates } from "@/lib/mock-db";
import { CATEGORY_LABELS } from "@/lib/playbooks/form";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import { describeTrigger, formatTimestamp, formatUsd, nextRunOf } from "@/lib/playbooks/view";
import { runPlaybookAction, togglePlaybookAction } from "./actions";

export default async function PlaybooksPage({ searchParams }: { searchParams: Promise<{ error?: string; toast?: string }> }) {
  const user = await requireRole(["power_user", "admin"]);
  const params = await searchParams;
  const errors = errorSentences(params.error);

  // The Recursive Factory project may have been imported after startup; seeding is idempotent.
  if (seedPlaybookTemplates()) {
    syncPlaybookSchedules();
  }

  const projects = user.role === "admin" ? listAllProjects() : listProjectsForUser(user.id);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const summaries = listPlaybookSummaries({ projectIds: projects.map((project) => project.id) });

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold uppercase tracking-wider">Playbooks</h1>
          <p className="text-sm text-muted">
            Reusable, scheduled or on-demand agent runbooks that watch and improve your applications. Findings land in the attention inbox.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/playbooks/models" className="rf-button-secondary">
            Models and Effort
          </Link>
          <Link href="/playbooks/developer-profile" className="rf-button-secondary">
            Developer Profile
          </Link>
          <Link href="/playbooks/new" className="rf-button-primary">
            New Playbook
          </Link>
        </div>
      </div>

      {params.toast ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Playbook {params.toast}.</p> : null}
      {errors.length ? (
        <div role="alert" className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {errors.map((sentence) => (
            <p key={sentence}>{sentence}</p>
          ))}
        </div>
      ) : null}

      {summaries.length === 0 ? (
        <EmptyState title="No playbooks" description="Playbook templates are created for the Recursive Factory project once it exists. You can also create your own." />
      ) : (
        <div className="rf-panel overflow-x-auto p-4">
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-wider text-muted">
              <tr>
                <th className="px-2 py-2">Playbook</th>
                <th className="px-2 py-2">Trigger / next run</th>
                <th className="px-2 py-2">Model / effort</th>
                <th className="px-2 py-2">Last run</th>
                <th className="px-2 py-2">Last cost</th>
                <th className="px-2 py-2">30 days</th>
                <th className="px-2 py-2">Enabled</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {summaries.map(({ playbook, lastRun, costLast30DaysUsd }) => (
                <tr key={playbook.id} className="border-t border-neutral-900 align-top">
                  <td className="px-2 py-3">
                    <Link href={`/playbooks/${playbook.id}`} className="font-semibold text-text hover:text-accent">
                      {playbook.name}
                    </Link>
                    <p className="text-xs uppercase text-muted">
                      {CATEGORY_LABELS[playbook.category]} • {projectNames.get(playbook.projectId) ?? playbook.projectId}
                    </p>
                  </td>
                  <td className="px-2 py-3 text-xs">
                    <p>{describeTrigger(playbook)}</p>
                    <p className="text-muted">{nextRunOf(playbook) ? `next ${formatTimestamp(nextRunOf(playbook))}` : playbook.trigger.kind === "cron" ? "not scheduled (disabled)" : "on demand"}</p>
                  </td>
                  <td className="px-2 py-3 text-xs">
                    <p>{describeModel(playbook)}</p>
                    <p className="text-muted">{describeEffort(playbook)}</p>
                  </td>
                  <td className="px-2 py-3">
                    {lastRun ? (
                      <Link href={`/playbooks/${playbook.id}?run=${lastRun.id}`}>
                        <PlaybookRunStatusBadge status={lastRun.status} />
                        <p className="mt-1 text-xs text-muted">{formatTimestamp(lastRun.finishedAt ?? lastRun.queuedAt)}</p>
                      </Link>
                    ) : (
                      <span className="text-xs text-muted">never run</span>
                    )}
                  </td>
                  <td className="px-2 py-3 text-xs">{formatUsd(lastRun?.costUsd)}</td>
                  <td className="px-2 py-3 text-xs">{formatUsd(costLast30DaysUsd)}</td>
                  <td className="px-2 py-3">
                    <form action={togglePlaybookAction}>
                      <input type="hidden" name="playbookId" value={playbook.id} />
                      <input type="hidden" name="enabled" value={String(!playbook.enabled)} />
                      <input type="hidden" name="returnTo" value="/playbooks" />
                      <button type="submit" className="rf-button-secondary" aria-pressed={playbook.enabled}>
                        {playbook.enabled ? "On" : "Off"}
                      </button>
                    </form>
                  </td>
                  <td className="px-2 py-3">
                    {playbook.requiresInput ? (
                      <Link href={`/playbooks/${playbook.id}#run`} className="rf-button-secondary">
                        Run…
                      </Link>
                    ) : (
                      <form action={runPlaybookAction}>
                        <input type="hidden" name="playbookId" value={playbook.id} />
                        <button type="submit" className="rf-button-primary">
                          Run now
                        </button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <FeedbackSlot subjectType="page" subjectId="/playbooks" pagePath="/playbooks" />
    </section>
  );
}
