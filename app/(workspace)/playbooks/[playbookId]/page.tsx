import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { AutoRefresh } from "@/components/auto-refresh";
import { EmptyState } from "@/components/empty-state";
import { ListFilters, type RawParams } from "@/components/list-filters";
import { ListPager, pageHref } from "@/components/list-pager";
import { PlaybookForm } from "@/components/playbook-form";
import { PlaybookRunStatusBadge } from "@/components/playbook-status-badge";
import { requireRole } from "@/lib/auth";
import { FeedbackSlot, isRecent } from "@/components/feedback-slot";
import { GradeBadge, PlaybookVersionHistory, ProposalCard } from "@/components/playbook-loop-panels";
import {
  getPlaybook,
  listAgents,
  listAllProjects,
  getScopedPlaybookRun,
  pageInstructionProposals,
  pagePlaybookProposals,
  pagePlaybookRuns,
  listPlaybookVersions,
  listProjectsForUser,
  listReferenceExamples
} from "@/lib/mock-db";
import { errorSentences } from "@/lib/error-messages";
import { LIST_SPECS, parseListParams } from "@/lib/list-query";
import { managerScope } from "@/lib/list-scope";
import { GRADE_CRITERION_LABELS } from "@/lib/playbooks/grading";
import { checkProposalOutcome } from "@/lib/playbooks/proposals";
import { computeRunSignals, describeSignals } from "@/lib/playbooks/signals";
import { GRADE_CRITERIA } from "@/lib/types";
import { canAccessPlaybookProject } from "@/lib/playbooks/access";
import { instructionsPath, readAcceptedInstructions, supervisedSteps } from "@/lib/playbooks/builder-instructions";
import { describeTrigger, formatTimestamp, formatTokens, formatUsd, nextRunOf } from "@/lib/playbooks/view";
import { deletePlaybookAction, gradeRunAction, markReferenceExampleAction, removeReferenceExampleAction, runPlaybookAction, updatePlaybookAction } from "../actions";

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
  searchParams: Promise<{
    run?: string;
    error?: string;
    toast?: string;
    run_status?: string;
    run_type?: string;
    run_from?: string;
    run_to?: string;
    run_q?: string;
    run_cursor?: string;
    prop_cursor?: string;
    ins_cursor?: string;
  }>;
}) {
  const user = await requireRole(["power_user", "admin"]);
  const { playbookId } = await params;
  const query = await searchParams;
  const errors = errorSentences(query.error);
  const playbook = getPlaybook(playbookId);
  if (!playbook) {
    notFound();
  }
  if (!canAccessPlaybookProject(user, playbook.projectId)) {
    redirect("/playbooks?error=not_found");
  }

  const projects = user.role === "admin" ? listAllProjects() : listProjectsForUser(user.id);
  const rawQuery: RawParams = query;
  const scope = managerScope(user);
  const runRequest = parseListParams("playbookRuns", rawQuery, "run_");
  const runPage = pagePlaybookRuns(scope, playbook.id, runRequest.filters, runRequest.page);
  const runs = runPage.items;
  // A linked run is shown whatever page or filter the history is on, if it is this playbook's.
  const selected = (query.run ? getScopedPlaybookRun(scope, playbook.id, query.run) : undefined) ?? runs[0];
  const active = (["queued", "running"] as const).some((status) => pagePlaybookRuns(scope, playbook.id, { status }, { limit: 1 }).items.length > 0);
  const next = nextRunOf(playbook);
  const versions = listPlaybookVersions(playbook.id);
  const examples = listReferenceExamples(playbook.id);
  const proposalPage = pagePlaybookProposals(scope, playbook.id, parseListParams("plain", rawQuery, "prop_").page);
  const proposals = proposalPage.items;
  const signals = selected ? computeRunSignals(selected, playbook) : undefined;
  const selectedExample = selected ? examples.find((example) => example.runId === selected.id) : undefined;
  const finishedSelected = selected && selected.status !== "queued" && selected.status !== "running";
  const steps = supervisedSteps(playbook);
  const instructions = steps.length ? readAcceptedInstructions(playbook) : undefined;
  const correctionPage = steps.length ? pageInstructionProposals(scope, playbook.id, parseListParams("plain", rawQuery, "ins_").page) : { items: [] };
  const corrections = correctionPage.items;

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

      {query.toast ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Playbook {query.toast.replace(/_/g, " ")}.</p> : null}
      {errors.length ? (
        <div role="alert" className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {errors.map((sentence) => (
            <p key={sentence}>{sentence}</p>
          ))}
        </div>
      ) : null}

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
          <ListFilters
            action={`/playbooks/${playbook.id}`}
            params={rawQuery}
            prefix="run_"
            selects={[
              { name: "status", label: "Status", options: LIST_SPECS.playbookRuns.statuses },
              { name: "type", label: "Trigger", options: LIST_SPECS.playbookRuns.types }
            ]}
          />
          {runs.length === 0 ? (
            <EmptyState title="No runs yet" description="Runs appear here once the playbook has been triggered." />
          ) : (
            <ul className="space-y-2">
              {runs.map((run) => (
                <li key={run.id}>
                  <Link
                    href={pageHref(`/playbooks/${playbook.id}`, { ...rawQuery, run: run.id }, "", undefined)}
                    className={`block border px-3 py-2 text-sm ${selected?.id === run.id ? "border-accent bg-black" : "border-neutral-900 bg-black hover:border-accent"}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <PlaybookRunStatusBadge status={run.status} />
                      <span className="text-xs text-muted">{formatUsd(run.costUsd)}</span>
                    </div>
                    <p className="mt-1 flex items-center gap-2 text-xs text-muted">
                      {formatTimestamp(run.queuedAt)} • {run.trigger} • v{run.versionNumber ?? 1}
                      {run.grade ? <GradeBadge grade={run.grade} /> : null}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <ListPager path={`/playbooks/${playbook.id}`} params={rawQuery} page={runPage} prefix="run_" />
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
                {` • version ${selected.versionNumber ?? 1}`}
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

      {selected && signals ? (
        <div className="grid gap-4 lg:grid-cols-2" id="grade">
          <div className="rf-panel p-5">
            <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Signals and grade of run {selected.id}</h2>
            <p className="text-xs text-muted">Computed by the application, no model involved: {describeSignals(signals)}</p>
            {selected.grade ? (
              <div className="mt-3 space-y-1 text-sm">
                <p>
                  Overall <GradeBadge grade={selected.grade} /> by <span className="font-mono text-xs">{selected.grade.gradedBy}</span>
                </p>
                <ul className="grid grid-cols-2 gap-x-4 text-xs text-muted">
                  {GRADE_CRITERIA.map((criterion) => (
                    <li key={criterion}>
                      {GRADE_CRITERION_LABELS[criterion]}: <span className="text-text">{selected.grade!.scores[criterion]}/5</span>
                    </li>
                  ))}
                </ul>
                <p className="text-xs">{selected.grade.justification}</p>
              </div>
            ) : (
              <p className="mt-3 text-xs text-muted">
                {selected.noModelCall
                  ? "Not graded. The Playbook Reviewer skips runs that did not use the model. You can set a grade here."
                  : "Not graded yet. The Playbook Reviewer grades finished runs daily; you can set or override the grade here."}
              </p>
            )}
            {finishedSelected ? (
              <form action={gradeRunAction} className="mt-4 space-y-2 border-t border-neutral-900 pt-3">
                <input type="hidden" name="runId" value={selected.id} />
                <div className="grid grid-cols-3 gap-2">
                  {[...GRADE_CRITERIA, "overall" as const].map((criterion) => (
                    <label key={criterion} className="text-[10px] uppercase tracking-wider text-accent">
                      {criterion === "overall" ? "Overall" : GRADE_CRITERION_LABELS[criterion]}
                      <input
                        name={criterion === "overall" ? "overall" : `score_${criterion}`}
                        type="number"
                        min={1}
                        max={5}
                        step={1}
                        required
                        defaultValue={criterion === "overall" ? selected.grade?.overall : selected.grade?.scores[criterion]}
                        className="rf-input mt-1"
                      />
                    </label>
                  ))}
                </div>
                <input name="justification" required maxLength={300} defaultValue={selected.grade?.justification} placeholder="One-line justification" className="rf-input" />
                <button type="submit" className="rf-button-secondary">
                  {selected.grade ? "Override grade" : "Set grade"}
                </button>
              </form>
            ) : null}
          </div>

          <div className="rf-panel p-5">
            <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Reference example</h2>
            {selectedExample ? (
              <p className="mb-2 text-sm">
                Marked <span className={selectedExample.kind === "good" ? "text-success" : "text-danger"}>{selectedExample.kind}</span>: {selectedExample.note}
              </p>
            ) : (
              <p className="mb-2 text-xs text-muted">Mark this run as a good or bad example of this playbook. The reviewer compares new runs against the examples (at most {5} are kept, newest first).</p>
            )}
            {finishedSelected ? (
              <form action={markReferenceExampleAction} className="space-y-2">
                <input type="hidden" name="runId" value={selected.id} />
                <select name="kind" defaultValue={selectedExample?.kind ?? "good"} className="rf-input">
                  <option value="good">Good example</option>
                  <option value="bad">Bad example</option>
                </select>
                <input name="note" required maxLength={1000} placeholder="Why?" defaultValue={selectedExample?.note} className="rf-input" />
                <button type="submit" className="rf-button-secondary">
                  {selectedExample ? "Update example" : "Mark as example"}
                </button>
              </form>
            ) : null}
            <div className="mt-4">
              <FeedbackSlot
                subjectType="playbook_run"
                subjectId={selected.id}
                projectId={selected.projectId}
                pagePath={`/playbooks/${playbook.id}`}
                promptKey={finishedSelected && isRecent(selected.finishedAt) ? selected.status : undefined}
              />
            </div>
          </div>
        </div>
      ) : null}

      {proposals.length || query.prop_cursor ? (
        <div className="rf-panel p-5" id="proposals">
          <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Proposed improvements</h2>
          <p className="mb-3 text-xs text-muted">Approve or reject them in the Improvement Pipeline. Highest priority first.</p>
          <ul className="space-y-3">
            {proposals.map((proposal) => (
              <li key={proposal.id}>
                <ProposalCard proposal={proposal} outcome={checkProposalOutcome(proposal, (run) => computeRunSignals(run, playbook))} />
              </li>
            ))}
          </ul>
          <ListPager path={`/playbooks/${playbook.id}`} params={rawQuery} page={proposalPage} prefix="prop_" hash="#proposals" />
        </div>
      ) : null}

      {examples.length ? (
        <div className="rf-panel p-5">
          <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Reference examples</h2>
          <ul className="space-y-2 text-sm">
            {examples.map((example) => (
              <li key={example.id} className="flex items-center justify-between gap-3 border border-neutral-900 bg-black px-3 py-2">
                <span>
                  <span className={example.kind === "good" ? "text-success" : "text-danger"}>{example.kind}</span> •{" "}
                  <Link href={`/playbooks/${playbook.id}?run=${example.runId}`} className="font-mono text-xs text-accent">
                    {example.runId}
                  </Link>{" "}
                  — {example.note}
                </span>
                <form action={removeReferenceExampleAction}>
                  <input type="hidden" name="playbookId" value={playbook.id} />
                  <input type="hidden" name="exampleId" value={example.id} />
                  <button type="submit" className="text-xs text-muted underline">
                    Remove
                  </button>
                </form>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {steps.length ? (
        <div className="rf-panel p-5" id="instructions">
          <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Instructions to planners and builders</h2>
          <p className="mb-3 text-xs text-muted">
            Instructs: {steps.map((step) => (step === "plan" ? "planning" : "building")).join(" and ")}. Rules come from {instructionsPath(playbook) ?? "this owner's builder-instructions file"} as the owner reviewed it.
          </p>
          {instructions?.rules.length ? (
            <ul className="space-y-2 text-sm">
              {instructions.rules.map((rule, index) => (
                <li key={index} className="border border-neutral-900 bg-black px-3 py-2">
                  <span className="mr-2 font-mono text-xs text-accent">{rule.when}</span>
                  {rule.rule}
                  <span className="block text-xs text-muted">Why: {rule.why}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">{playbook.builderInstructions?.blobId ? "The accepted version cannot be read, so no rules are delivered." : "No rules are in force yet."}</p>
          )}
          {corrections.length || query.ins_cursor ? (
            <>
              <h3 className="mb-2 mt-4 text-sm font-semibold uppercase tracking-wider text-accent">Corrections behind proposed rules</h3>
              <ul className="space-y-2 text-sm">
                {corrections.map((proposal) => (
                  <li key={proposal.id} className="border border-neutral-900 bg-black px-3 py-2">
                    <span className="mr-2 text-[10px] uppercase tracking-wider text-muted">
                      {proposal.id} • {proposal.status}
                    </span>
                    {proposal.rule}
                    <ul className="mt-1 text-xs text-muted">
                      {proposal.occurrences.map((occurrence, index) => (
                        <li key={index}>
                          {formatTimestamp(occurrence.at)} • {occurrence.sessionId} • {occurrence.kind === "plan" ? "plan" : "finished work"}: {occurrence.reason}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
              <ListPager path={`/playbooks/${playbook.id}`} params={rawQuery} page={correctionPage} prefix="ins_" hash="#instructions" />
            </>
          ) : null}
        </div>
      ) : null}

      <PlaybookVersionHistory playbookId={playbook.id} versions={versions} />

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
