import Link from "next/link";
import { notFound } from "next/navigation";

import { RunGraph } from "@/app/components/workflows/live-workflows";
import { AutoRefresh } from "@/components/auto-refresh";
import { ListFilters, type RawParams } from "@/components/list-filters";
import { ListPager } from "@/components/list-pager";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import { LIST_SPECS, parseListParams } from "@/lib/list-query";
import { memberScope } from "@/lib/list-scope";
import { getProjectById, listThreadStart, pageThreadMessages } from "@/lib/mock-db";
import { canManagePlaybooks } from "@/lib/playbooks/access";
import { runCostUsd } from "@/lib/workflows/engine";
import { isAppPath } from "@/lib/workflows/links";
import { getRun } from "@/lib/workflows/store";
import { runView } from "@/lib/workflows/view/snapshot";
import { cancelRunAction } from "../actions";

/** Messages the replay graph steps through. */
const REPLAY_MESSAGES = 500;

export default async function WorkflowRunPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string; runId: string }>;
  searchParams?: Promise<{ type?: string; from?: string; to?: string; q?: string; cursor?: string; limit?: string }>;
}) {
  const { projectId, runId } = await params;
  const user = await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const run = getRun(runId);
  if (!project || !run || run.projectId !== projectId) notFound();
  const rawQuery: RawParams = (await searchParams) ?? {};
  const scope = memberScope(user);
  const { filters, page: request } = parseListParams("thread", rawQuery);
  const page = pageThreadMessages(scope, runId, filters, request);
  const replay = listThreadStart(scope, runId, REPLAY_MESSAGES);
  const active = run.status === "running" || run.status === "waiting";

  return (
    <section className="space-y-6">
      {active ? <AutoRefresh intervalMs={4000} /> : null}
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / <Link href={`/projects/${projectId}/workflows`}>Workflows</Link> / {run.id}
      </div>
      <ProjectSubNav projectId={projectId} active="workflows" />

      <div className="rf-panel space-y-2 p-6">
        <h1 className="text-2xl font-bold uppercase tracking-wider">{run.title}</h1>
        <p className="text-sm text-muted">
          {run.templateKey} · owner {run.ownerRole} · <span className="uppercase text-text">{run.status}</span> · cost ${runCostUsd(run).toFixed(2)} of ${run.budgetUsd}
          {run.subject.sessionId ? (
            <>
              {" "}
              · <Link href={`/projects/${projectId}/sessions/${run.subject.sessionId}`}>session {run.subject.sessionId}</Link>
            </>
          ) : null}
          {run.subject.taskIds?.length ? ` · tasks ${run.subject.taskIds.join(", ")}` : ""}
        </p>
        {active && canManagePlaybooks(user) ? (
          <form action={cancelRunAction} className="flex flex-wrap items-center gap-3">
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="runId" value={run.id} />
            <PendingSubmitButton
              pendingLabel="Cancelling…"
              aria-describedby="cancel-run-warning"
              className="rf-button-secondary border-danger text-danger not-disabled:hover:bg-danger"
            >
              Cancel Run
            </PendingSubmitButton>
            <p id="cancel-run-warning" className="text-xs text-muted">
              Cancelling stops this run from starting more steps. Sessions and playbook runs it already started keep going.
            </p>
          </form>
        ) : null}
      </div>

      <div className="rf-panel p-5">
        <RunGraph projectId={projectId} name={run.title} run={runView(run)} thread={replay.messages} cut={replay.cut} />
      </div>

      <div className="rf-panel p-5">
        <h2 className="mb-3 text-lg uppercase tracking-wider text-accent">Thread</h2>
        <ListFilters action={`/projects/${projectId}/workflows/${runId}`} params={rawQuery} selects={[{ name: "type", label: "Kind", options: LIST_SPECS.thread.types }]} />
        <ol className="space-y-3">
          {page.items.map((message) => (
            <li key={message.id} className={`border-l-2 pl-3 ${message.kind === "handback" ? "border-warning" : message.verdict === "failed" ? "border-danger" : "border-accent"}`}>
              <p className="text-xs uppercase tracking-wider text-muted">
                {message.seq}. {message.role}
                {message.verdict ? ` · ${message.verdict.replace("_", " ")}` : ""} · {message.createdAt.slice(11, 19)}
              </p>
              <p className="whitespace-pre-wrap text-sm">{message.summary}</p>
              {message.reasons?.length ? (
                <ul className="list-disc pl-5 text-sm text-warning">
                  {message.reasons.map((reason, index) => (
                    <li key={index}>{reason}</li>
                  ))}
                </ul>
              ) : null}
              {message.evidence?.filter((entry) => isAppPath(entry.href)).map((entry) => (
                <Link key={entry.href} href={entry.href} className="mr-3 text-xs">
                  {entry.label}
                </Link>
              ))}
            </li>
          ))}
        </ol>
        <ListPager path={`/projects/${projectId}/workflows/${runId}`} params={rawQuery} page={page} />
      </div>
    </section>
  );
}
