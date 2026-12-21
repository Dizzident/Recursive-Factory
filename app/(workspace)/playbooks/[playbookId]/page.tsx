import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { AutoRefresh } from "@/components/auto-refresh";
import { EmptyState } from "@/components/empty-state";
import { PlaybookForm } from "@/components/playbook-form";
import { PlaybookRunStatusBadge } from "@/components/playbook-status-badge";
import { requireRole } from "@/lib/auth";
import { getPlaybook, listAgents, listAllProjects, listPlaybookRuns, listProjectsForUser } from "@/lib/mock-db";
import { canAccessPlaybookProject } from "@/lib/playbooks/access";
import { describeTrigger, formatTimestamp, formatTokens, formatUsd, nextRunOf } from "@/lib/playbooks/view";
import { deletePlaybookAction, runPlaybookAction, updatePlaybookAction } from "../actions";

const SEVERITY_STYLES = {
  info: "text-accent",
  warning: "text-warning",
  critical: "text-danger"
} as const;

export default async function PlaybookDetailPage({
  params,
  searchParams
}: {
  params: Promise<{ playbookId: string }>;
  searchParams: Promise<{ run?: string; error?: string; toast?: string }>;
}) {
  const user = await requireRole(["power_user", "admin"]);
  const { playbookId } = await params;
  const query = await searchParams;
  const playbook = getPlaybook(playbookId);
  if (!playbook) {
    notFound();
  }
  if (!canAccessPlaybookProject(user, playbook.projectId)) {
    redirect("/playbooks?error=not_found");
  }

  const projects = user.role === "admin" ? listAllProjects() : listProjectsForUser(user.id);
  const runs = listPlaybookRuns(playbook.id, 30);
  const selected = runs.find((run) => run.id === query.run) ?? runs[0];
  const active = runs.some((run) => run.status === "queued" || run.status === "running");
  const next = nextRunOf(playbook);

  return (
    <section className="space-y-6">
      {active ? <AutoRefresh /> : null}
      <div>
        <Link href="/playbooks" className="text-xs uppercase tracking-wider text-muted hover:text-accent">
          ← Playbooks
        </Link>
        <h1 className="text-2xl font-bold uppercase tracking-wider">{playbook.name}</h1>
        <p className="text-sm text-muted">
          {describeTrigger(playbook)} • {playbook.enabled ? (next ? `next run ${formatTimestamp(next)}` : "enabled") : "disabled"}
        </p>
      </div>

      {query.toast ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Playbook {query.toast}.</p> : null}
      {query.error ? <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">{query.error}</p> : null}

      <div className="rf-panel p-6" id="run">
        <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Run now</h2>
        <form action={runPlaybookAction} className="space-y-3">
          <input type="hidden" name="playbookId" value={playbook.id} />
          {playbook.requiresInput ? (
            <label className="block text-xs uppercase tracking-wider text-accent">
              Input (for example the feature request)
              <textarea name="input" rows={4} required maxLength={8000} className="rf-input mt-2" />
            </label>
          ) : null}
          <button type="submit" disabled={active} className="rf-button-primary disabled:opacity-60">
            {active ? "Run in progress…" : "Run now"}
          </button>
          <span className="ml-3 text-xs text-muted">
            Budget ${playbook.budget.maxBudgetUsd} • {playbook.budget.maxTurns} turns • {playbook.budget.timeoutMinutes} min
          </span>
        </form>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1fr_1.4fr]">
        <div className="rf-panel p-5">
          <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Run history</h2>
          {runs.length === 0 ? (
            <EmptyState title="No runs yet" description="Runs appear here once the playbook has been triggered." />
          ) : (
            <ul className="space-y-2">
              {runs.map((run) => (
                <li key={run.id}>
                  <Link
                    href={`/playbooks/${playbook.id}?run=${run.id}`}
                    className={`block border px-3 py-2 text-sm ${selected?.id === run.id ? "border-accent bg-black" : "border-neutral-900 bg-black hover:border-accent"}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <PlaybookRunStatusBadge status={run.status} />
                      <span className="text-xs text-muted">{formatUsd(run.costUsd)}</span>
                    </div>
                    <p className="mt-1 text-xs text-muted">
                      {formatTimestamp(run.queuedAt)} • {run.trigger}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rf-panel p-5">
          <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Run report</h2>
          {!selected ? (
            <p className="text-sm text-muted">Select a run to see its report.</p>
          ) : (
            <div className="space-y-3 text-sm">
              <div className="flex flex-wrap items-center gap-3">
                <PlaybookRunStatusBadge status={selected.status} />
                <span className="text-xs text-muted">
                  started {formatTimestamp(selected.startedAt ?? selected.queuedAt)} • finished {formatTimestamp(selected.finishedAt)}
                </span>
              </div>
              <p className="text-xs text-muted">
                Cost {formatUsd(selected.costUsd)}
                {selected.usage
                  ? ` • tokens in ${formatTokens(selected.usage.inputTokens)} / out ${formatTokens(selected.usage.outputTokens)} / cache write ${formatTokens(selected.usage.cacheCreationTokens)} / cache read ${formatTokens(selected.usage.cacheReadTokens)}`
                  : ""}
                {selected.claudeSessionId ? ` • Claude session ${selected.claudeSessionId}` : ""}
              </p>
              {selected.input ? <p className="whitespace-pre-line border border-neutral-900 bg-black p-2 text-xs text-muted">Input: {selected.input}</p> : null}
              {selected.error ? <p className="border border-danger bg-danger/10 px-3 py-2 text-danger">{selected.error}</p> : null}
              {selected.report ? (
                <>
                  <p className="font-semibold">
                    Health: <span className={selected.report.health === "ok" ? "text-success" : selected.report.health === "degraded" ? "text-warning" : "text-danger"}>{selected.report.health}</span>
                  </p>
                  <p className="whitespace-pre-line text-text">{selected.report.summary}</p>
                  <ul className="space-y-2">
                    {selected.report.findings.map((finding, index) => (
                      <li key={`${finding.title}-${index}`} className="border border-neutral-900 bg-black p-3">
                        <p className="font-semibold">
                          <span className={`mr-2 text-[10px] uppercase tracking-wider ${SEVERITY_STYLES[finding.severity]}`}>
                            {finding.severity} • {finding.kind}
                          </span>
                          {finding.title}
                        </p>
                        <p className="mt-1 whitespace-pre-line text-muted">{finding.detail}</p>
                        {finding.recommendation ? <p className="mt-1 whitespace-pre-line text-xs text-text">Recommendation: {finding.recommendation}</p> : null}
                      </li>
                    ))}
                    {selected.report.findings.length === 0 ? <li className="text-muted">No findings.</li> : null}
                  </ul>
                </>
              ) : null}
            </div>
          )}
        </div>
      </div>

      <div className="rf-panel p-6">
        <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Edit playbook</h2>
        <PlaybookForm
          action={updatePlaybookAction}
          playbook={playbook}
          projects={projects}
          agents={listAgents().filter((agent) => agent.isActive || agent.id === playbook.agentId)}
          submitLabel="Save changes"
        />
        <form action={deletePlaybookAction} className="mt-6 border-t border-neutral-900 pt-4">
          <input type="hidden" name="playbookId" value={playbook.id} />
          <button type="submit" className="rf-button-critical">
            Delete playbook and its run history
          </button>
        </form>
      </div>
    </section>
  );
}
