import Link from "next/link";
import { notFound } from "next/navigation";

import { LiveWorkflows } from "@/app/components/workflows/live-workflows";
import { ListFilters, type RawParams } from "@/components/list-filters";
import { ListPager } from "@/components/list-pager";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { LIST_SPECS, listHref, parseListParams } from "@/lib/list-query";
import { memberScope } from "@/lib/list-scope";
import { getProjectById, pageWorkflowRuns } from "@/lib/mock-db";
import { canManagePlaybooks } from "@/lib/playbooks/access";
import { runCostUsd } from "@/lib/workflows/engine";
import { listDefinitions } from "@/lib/workflows/store";
import { workflowSnapshot } from "@/lib/workflows/view/snapshot";
import { saveWorkflowGraphAction, saveWorkflowSettingsAction, startWorkflowAction } from "./actions";

export default async function WorkflowsPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ saved?: string; asked?: string; error?: string; status?: string; type?: string; from?: string; to?: string; q?: string; cursor?: string }>;
}) {
  const { projectId } = await params;
  const user = await requireProjectAccess(projectId);
  const query = await searchParams;
  const project = getProjectById(projectId);
  if (!project) notFound();
  const mayManage = canManagePlaybooks(user);
  const definitions = listDefinitions(projectId);
  const rawQuery: RawParams = query;
  const { filters, page: request } = parseListParams("workflowRuns", rawQuery);
  const scope = memberScope(user);
  const page = pageWorkflowRuns(scope, projectId, filters, request);
  const runs = page.items;
  // The live view takes the same filters.
  const liveQuery = listHref("", filters).slice(1);

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> / <Link href={`/projects/${projectId}`}>{project.name}</Link> / Workflows
      </div>
      <ProjectSubNav projectId={projectId} active="workflows" />
      {query.saved ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Workflow saved.</p> : null}
      {query.asked ? <p className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">This change waits for a decision on the dashboard: another administrator has to approve it.</p> : null}
      {query.error ? <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Not done: {query.error.replace(/_/g, " ")}</p> : null}

      <div className="rf-panel p-6">
        <h1 className="text-3xl font-bold uppercase tracking-wider">Workflows</h1>
        <p className="mt-2 max-w-3xl text-sm text-muted">Ordered steps across playbooks, owners and sessions. Each run has an owner and one shared record of what every step found.</p>
      </div>

      <div className="rf-panel p-5">
        <h2 className="mb-3 text-lg uppercase tracking-wider text-accent">Live view</h2>
        <LiveWorkflows projectId={projectId} initial={workflowSnapshot(projectId, scope, filters)} query={liveQuery} />
      </div>

      <div className="rf-panel p-5">
        <h2 className="mb-3 text-lg uppercase tracking-wider text-accent">Runs</h2>
        <ListFilters
          action={`/projects/${projectId}/workflows`}
          params={rawQuery}
          selects={[
            { name: "status", label: "Status", options: LIST_SPECS.workflowRuns.statuses },
            { name: "type", label: "Workflow", options: definitions.map((definition) => ({ value: definition.templateKey, label: definition.name })) }
          ]}
        />
        {runs.length ? (
          <ul className="space-y-1 text-sm">
            {runs.map((run) => (
              <li key={run.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-900 py-2">
                <Link href={`/projects/${projectId}/workflows/${run.id}`}>{run.title}</Link>
                <span className="text-xs uppercase text-muted">
                  {run.templateKey} ·{" "}
                  <span className={run.status === "failed" ? "text-danger" : run.status === "waiting" ? "text-warning" : run.status === "completed" ? "text-success" : "text-accent"}>{run.status}</span> · ${runCostUsd(run).toFixed(2)} ·{" "}
                  {run.createdAt.slice(0, 16).replace("T", " ")}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">No runs yet.</p>
        )}
        <ListPager path={`/projects/${projectId}/workflows`} params={rawQuery} page={page} />
      </div>

      {definitions.map((definition) => (
        <details key={definition.templateKey} className="rf-panel p-5">
          <summary className="cursor-pointer text-sm uppercase tracking-wider text-accent">
            {definition.name} <span className={definition.enabled ? "text-success" : "text-muted"}>({definition.enabled ? "on" : "off"}, version {definition.version})</span>
          </summary>
          <p className="mt-2 text-sm text-muted">{definition.description}</p>
          <ol className="mt-3 space-y-1 text-xs">
            {definition.steps.map((step) => (
              <li key={step.id}>
                <span className="text-text">{step.name}</span>
                <span className="text-muted">
                  {" "}
                  — {step.role}, {step.kind}
                  {step.needs.length ? `, after ${step.needs.join(", ")}` : ""}
                  {step.slot ? ` (not yet available: ${step.slot})` : ""}
                </span>
              </li>
            ))}
          </ol>
          {mayManage ? (
            <>
              <form action={saveWorkflowSettingsAction} className="mt-4 flex flex-wrap items-end gap-4">
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="templateKey" value={definition.templateKey} />
                <label className="text-xs uppercase tracking-wider text-accent">
                  <input type="checkbox" name="enabled" defaultChecked={definition.enabled} className="mr-2" />
                  Enabled
                </label>
                <label className="text-xs uppercase tracking-wider text-accent">
                  Run budget (USD)
                  <input type="number" name="budgetUsd" step="0.5" min="0.5" max="500" defaultValue={definition.budgetUsd} className="rf-input mt-1 w-32" />
                </label>
                {definition.steps
                  .filter((step) => step.loop)
                  .map((step) => (
                    <label key={step.id} className="text-xs uppercase tracking-wider text-accent">
                      Retry limit: {step.name}
                      <input type="number" name={`limit:${step.id}`} min="0" max="10" defaultValue={Object.values(step.loop!)[0]!.limit} className="rf-input mt-1 w-24" />
                    </label>
                  ))}
                <button type="submit" className="rf-button-primary">
                  Save
                </button>
              </form>
              {definition.templateKey !== "change-delivery" ? (
                <form action={startWorkflowAction} className="mt-4 flex flex-wrap items-end gap-3">
                  <input type="hidden" name="projectId" value={projectId} />
                  <input type="hidden" name="templateKey" value={definition.templateKey} />
                  <label className="min-w-64 flex-1 text-xs uppercase tracking-wider text-accent">
                    Description (needed for a new feature)
                    <textarea name="description" rows={2} className="rf-input mt-1" />
                  </label>
                  <button type="submit" className="rf-button-secondary">
                    Start now
                  </button>
                </form>
              ) : null}
            </>
          ) : null}
          {user.role === "admin" ? (
            <form action={saveWorkflowGraphAction} className="mt-4 space-y-2">
              <input type="hidden" name="projectId" value={projectId} />
              <input type="hidden" name="templateKey" value={definition.templateKey} />
              <label className="block text-xs uppercase tracking-wider text-accent">
                Graph (administrators)
                <textarea name="graph" rows={12} className="rf-input mt-1 font-mono text-xs" defaultValue={JSON.stringify({ steps: definition.steps, triggers: definition.triggers }, null, 2)} />
              </label>
              <button type="submit" className="rf-button-secondary">
                Save graph
              </button>
            </form>
          ) : null}
        </details>
      ))}
    </section>
  );
}
