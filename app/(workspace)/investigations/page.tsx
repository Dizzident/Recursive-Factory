import Link from "next/link";

import { AutoRefresh } from "@/components/auto-refresh";
import { EmptyState } from "@/components/empty-state";
import { FeedbackSlot, isRecent } from "@/components/feedback-slot";
import { ListFilters, type RawParams } from "@/components/list-filters";
import { ListPager, pageHref } from "@/components/list-pager";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { requireSessionUser } from "@/lib/auth";
import { LIST_SPECS, parseListParams } from "@/lib/list-query";
import { memberScope } from "@/lib/list-scope";
import { getInvestigation, hasProjectAccess, listProjectsForUser, pageInvestigations } from "@/lib/mock-db";
import type { Investigation } from "@/lib/types";
import { startInvestigationAction } from "./actions";

const ERROR_MESSAGES: Record<string, string> = {
  missing_query: "Enter an investigation query before starting.",
  project_access_denied: "Choose a project you have access to."
};

function scopeLabel(scope: Investigation["scope"]): string {
  return scope === "all_services" ? "All Services" : "Parent Repo Only";
}

function buildMarkdownReport(investigation: Investigation, projectName: string): string {
  return [
    `# Investigation Report`,
    ``,
    `- Project: ${projectName}`,
    `- Query: ${investigation.query}`,
    `- Scope: ${scopeLabel(investigation.scope)}`,
    `- Generated: ${investigation.updatedAt}`,
    ``,
    `## Summary`,
    investigation.summary ?? "",
    ``,
    `## Findings`,
    ...(investigation.items ?? []).flatMap((item) => [
      ``,
      `### ${item.service} • ${item.filePath}${item.line ? `:${item.line}` : ""}`,
      ...(item.insight ? [item.insight, ``] : []),
      ...(item.githubUrl ? [item.githubUrl, ``] : []),
      "```",
      item.snippet,
      "```"
    ])
  ].join("\n");
}

export default async function InvestigationsPage({
  searchParams
}: {
  /** `projectId` preselects the form's project; the list's own filters are `list_*`. */
  searchParams: Promise<{ id?: string; projectId?: string; error?: string } & Record<string, string | undefined>>;
}) {
  const user = await requireSessionUser();
  const params = await searchParams;
  const projects = listProjectsForUser(user.id);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));

  // Only show investigations for projects this user can access.
  const requested = params.id ? getInvestigation(params.id) : undefined;
  const investigation = requested && hasProjectAccess(user.id, requested.projectId) ? requested : undefined;
  const rawQuery: RawParams = params;
  const { filters, page: request } = parseListParams("investigations", rawQuery, "list_");
  const list = pageInvestigations(memberScope(user), filters, request);

  const selectedProjectId = investigation?.projectId ?? params.projectId ?? projects[0]?.id ?? "";
  const errorMessage = params.error ? ERROR_MESSAGES[params.error] ?? "Could not start the investigation." : undefined;
  const completed = investigation?.status === "completed" ? investigation : undefined;
  const projectName = investigation ? projectNames.get(investigation.projectId) ?? investigation.projectId : "";
  const exportHref = completed
    ? `data:text/markdown;charset=utf-8,${encodeURIComponent(buildMarkdownReport(completed, projectName))}`
    : "#";

  return (
    <section className="space-y-6">
      <div className="rf-panel p-6">
        <h1 className="text-3xl font-bold uppercase tracking-wider">Investigation Mode</h1>
        <p className="mt-2 text-sm text-muted">
          Run deep-dive analysis queries across parent repository or all linked services.
        </p>

        {errorMessage ? (
          <p className="mt-4 border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">{errorMessage}</p>
        ) : null}
        {params.id && !investigation ? (
          <p className="mt-4 border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Investigation not found.</p>
        ) : null}
        {investigation ? (
          <div className="mt-4">
            <FeedbackSlot
              subjectType="investigation"
              subjectId={investigation.id}
              projectId={investigation.projectId}
              pagePath="/investigations"
              promptKey={investigation.status !== "running" && isRecent(investigation.updatedAt) ? investigation.status : undefined}
            />
          </div>
        ) : null}

        {projects.length === 0 ? (
          <div className="mt-6">
            <EmptyState title="No Projects" description="You need access to a project before you can run an investigation." />
          </div>
        ) : (
          <form action={startInvestigationAction} className="mt-6 space-y-4">
            <label className="block text-xs uppercase tracking-wider text-accent">
              Project
              <select name="projectId" defaultValue={selectedProjectId} className="rf-input mt-2">
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs uppercase tracking-wider text-accent">
              Investigation Query
              <input
                name="query"
                required
                maxLength={2000}
                defaultValue={investigation?.query ?? ""}
                placeholder="Analyze security patterns across all services"
                className="rf-input mt-2"
              />
            </label>

            <fieldset className="space-y-2">
              <legend className="text-xs uppercase tracking-wider text-accent">Scope Selector</legend>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="scope" value="parent_repo" defaultChecked={investigation?.scope !== "all_services"} />
                Parent Repo Only
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="scope" value="all_services" defaultChecked={investigation?.scope === "all_services"} />
                All Services
              </label>
            </fieldset>

            <div className="flex flex-wrap gap-2">
              <PendingSubmitButton pendingLabel="Starting…" className="rf-button-primary">
                Start Investigation
              </PendingSubmitButton>
              <a
                href={exportHref}
                download={completed ? `investigation-${completed.id}.md` : undefined}
                aria-disabled={!completed}
                className={`border px-4 py-2 text-xs font-bold uppercase tracking-wider ${
                  completed
                    ? "border-accent text-text hover:bg-accent hover:text-black"
                    : "pointer-events-none cursor-not-allowed border-neutral-900 text-neutral-700"
                }`}
              >
                Export Report
              </a>
              <Link href="/investigations" className="rf-button-secondary">
                Close
              </Link>
            </div>
          </form>
        )}
      </div>

      <div className="rf-panel p-6">
        <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">Results</h2>
        {!investigation ? (
          <div className="mt-3">
            <EmptyState title="No Results Loaded" description="Enter a query and click Start Investigation." />
          </div>
        ) : investigation.status === "running" ? (
          <div className="mt-4 border border-neutral-900 bg-black p-4 text-sm" aria-live="polite">
            <AutoRefresh />
            <p className="animate-pulse text-accent">Investigating {projectName}…</p>
            <p className="mt-1 text-xs text-muted">
              Checking out the parent repository and analyzing code ({scopeLabel(investigation.scope)}). This can take a few minutes.
            </p>
          </div>
        ) : investigation.status === "failed" ? (
          <div role="alert" className="mt-4 border-l-4 border-danger bg-panel p-4 text-sm">
            <p className="font-semibold uppercase tracking-wider text-danger">Investigation Failed</p>
            <p className="mt-1 text-danger">{investigation.error}</p>
            {investigation.errorCode === "auth_unavailable" ? (
              user.role === "admin" || user.role === "power_user" ? (
                <Link href={`/projects/${encodeURIComponent(investigation.projectId)}/claude-login`} className="mt-2 inline-block text-accent">
                  Sign this project in to Claude, then run the investigation again →
                </Link>
              ) : (
                <p className="mt-2 text-muted">Ask an admin or power user to sign this project in to Claude.</p>
              )
            ) : (
              <p className="mt-2 text-muted">Adjust the query if needed and start the investigation again.</p>
            )}
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <p className="text-xs uppercase tracking-wider text-muted">
              {projectName} • {scopeLabel(investigation.scope)} • {investigation.items?.length ?? 0} finding(s)
            </p>
            <p className="whitespace-pre-wrap border border-neutral-900 bg-black px-3 py-2 text-sm">{investigation.summary}</p>
            {(investigation.items ?? []).map((item, index) => (
              <article key={`${item.filePath}-${item.line ?? index}`} className="border border-accent p-4">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                  <p className="font-medium">
                    {item.service} • {item.filePath}
                    {item.line ? `:${item.line}` : ""}
                  </p>
                  {item.githubUrl ? (
                    <a href={item.githubUrl} target="_blank" rel="noreferrer" className="font-medium text-accent">
                      Open in GitHub
                    </a>
                  ) : null}
                </div>
                {item.insight ? <p className="mb-2 text-sm text-muted">{item.insight}</p> : null}
                {item.snippet ? (
                  <pre className="overflow-x-auto border border-neutral-900 bg-black p-3 text-xs text-success">{item.snippet}</pre>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </div>

      <div className="rf-panel p-6" id="history">
        <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">Recent Investigations</h2>
        <div className="mt-3">
          <ListFilters
            action="/investigations"
            params={rawQuery}
            prefix="list_"
            selects={[
              { name: "projectId", label: "Project", options: projects.map((project) => ({ value: project.id, label: project.name })) },
              { name: "status", label: "Status", options: LIST_SPECS.investigations.statuses },
              { name: "type", label: "Scope", options: LIST_SPECS.investigations.types.map((scope) => ({ value: scope, label: scopeLabel(scope as Investigation["scope"]) })) }
            ]}
          />
        </div>
        {list.items.length ? (
          <ul className="mt-3 space-y-2 text-sm">
            {list.items.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 border border-neutral-900 bg-black px-3 py-2">
                <Link href={pageHref("/investigations", { ...rawQuery, id: entry.id }, "", undefined)} className="text-text hover:text-accent">
                  {entry.query}
                </Link>
                <span className="text-xs uppercase tracking-wider text-muted">
                  {projectNames.get(entry.projectId) ?? entry.projectId} • {entry.status}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-muted">No investigations match.</p>
        )}
        <ListPager path="/investigations" params={rawQuery} page={list} prefix="list_" hash="#history" />
      </div>
    </section>
  );
}
