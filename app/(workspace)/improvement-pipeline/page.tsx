import { FeedbackSlot } from "@/components/feedback-slot";
import { WorkflowHistoryLink } from "@/components/workflow-history-link";
import { requireRole } from "@/lib/auth";
import { requireSessionUser } from "@/lib/auth";
import { EmptyState } from "@/components/empty-state";
import { ListFilters, TRANSIENT_PARAMS, type RawParams } from "@/components/list-filters";
import { ListPager, pageHref } from "@/components/list-pager";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { ProposalCard } from "@/components/playbook-loop-panels";
import { waitsForEarlierSlice } from "@/lib/autonomy/slice-order";
import { getNewTaskHold } from "@/lib/dispatch/pause";
import { errorSentences } from "@/lib/error-messages";
import { allowedTaskActions } from "@/lib/improvement-actions";
import { LIST_SPECS, parseListParams } from "@/lib/list-query";
import { pipelineScope } from "@/lib/list-scope";
import {
  CI_WATCH_SOURCE,
  countImprovementTasks,
  findDecisionByKey,
  getImprovementTask,
  improvementTaskProjectId,
  getPlaybook,
  getPlaybookProposal,
  getSessionById,
  listProjectsForUser,
  listTasksMergedInto,
  pageImprovementTasks
} from "@/lib/mock-db";
import { checkProposalOutcome } from "@/lib/playbooks/proposals";
import { computeRunSignals } from "@/lib/playbooks/signals";
import type { ImprovementTask } from "@/lib/types";
import { approvePlaybookProposalAction, rejectPlaybookProposalAction, updateTaskStatusAction } from "./actions";

/** Shown only while the task really waits: not once it is being planned, worked on or finished. */
const REQUEUED_NOTES: Record<NonNullable<ImprovementTask["requeuedAfter"]>, string> = {
  gave_way: "Waiting again: its plan made way for more urgent work.",
  split: "Waiting again: its plan touched too many parts of the code, so its tasks were sent back to be planned separately.",
  plan_cap: "Waiting again: the plan for its group reached the limit of one plan, so its tasks were sent back to be planned separately."
};

function requeuedNote(task: ImprovementTask): string | undefined {
  return task.requeuedAfter && task.status === "queued" && !task.dispatchSessionId && !task.dispatchState ? REQUEUED_NOTES[task.requeuedAfter] : undefined;
}

const TYPE_LABELS: Record<ImprovementTask["type"], string> = { scaffolding_update: "Scaffolding", application_update: "Code", playbook_update: "Playbook", documentation_update: "Docs" };

export default async function ImprovementPipelinePage({
  searchParams
}: {
  searchParams: Promise<{
    /** The status tab. */
    filter?: string;
    projectId?: string;
    type?: string;
    from?: string;
    to?: string;
    q?: string;
    cursor?: string;
    limit?: string;
    taskId?: string;
    error?: string;
    toast?: string;
  }>;
}) {
  await requireRole(["power_user", "admin"]);
  const user = await requireSessionUser();
  const params: RawParams = await searchParams;
  const errors = errorSentences(params.error);
  const text = (name: string) => (typeof params[name] === "string" ? (params[name] as string) : undefined);
  const { filters, page: request } = parseListParams("tasks", { ...params, status: text("filter") });
  const filter = filters.status ?? "all";
  const scope = pipelineScope(user);
  const page = pageImprovementTasks(scope, filters, request);
  const tasks = page.items;
  const total = countImprovementTasks(scope, filters);
  const taskId = text("taskId");
  const selectedTask = taskId ? getImprovementTask(taskId) : tasks[0];
  // A CI watch task quotes the project's logs, with its run and commit: only the project's members read those.
  const hideText = selectedTask?.sourceSessionId === CI_WATCH_SOURCE && !scope.memberProjectIds.includes(selectedTask.projectId ?? "");
  const dispatchSession = selectedTask?.dispatchSessionId ? getSessionById(selectedTask.dispatchSessionId) : undefined;
  const actions = selectedTask ? allowedTaskActions(selectedTask, Boolean(dispatchSession)) : undefined;
  const projects = listProjectsForUser(user.id);
  const held = projects.flatMap((project) => {
    const hold = getNewTaskHold(project.id);
    return hold ? [{ project, hold }] : [];
  });
  const sliceWait = selectedTask?.status === "queued" && !selectedTask.dispatchSessionId ? waitsForEarlierSlice(selectedTask) : undefined;
  const listParams: RawParams = Object.fromEntries(Object.entries(params).filter(([name]) => name !== "taskId" && !TRANSIENT_PARAMS.includes(name)));
  const taskHref = (id: string) => `${pageHref("/improvement-pipeline", { ...listParams, filter }, "", text("cursor"))}&taskId=${encodeURIComponent(id)}`;

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold uppercase tracking-wider">Improvement Pipeline</h1>
        <p className="text-sm text-muted">Review and manage self-reflection improvements from completed sessions.</p>
      </div>

      {params.toast ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">
          Improvement task updated.
        </p>
      ) : null}
      {errors.length ? (
        <div role="alert" className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {errors.map((sentence) => (
            <p key={sentence}>{sentence}</p>
          ))}
        </div>
      ) : null}

      {held.map(({ project, hold }) => (
        <p key={project.id} role="status" className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
          New tasks of {project.name} are on hold{hold.since ? ` since ${new Date(hold.since).toLocaleString()}` : ""}: no queued task is started, also one added later.{" "}
          <a href={`/projects/${encodeURIComponent(project.id)}/autonomy#hold-tasks`} className="text-accent underline">
            Autonomy settings
          </a>
        </p>
      ))}

      <div className="flex flex-wrap gap-2 border border-accent bg-panel p-2">
        {[
          { key: "all", label: "All" },
          { key: "queued", label: "Queued" },
          { key: "testing", label: "Testing" },
          { key: "deployed", label: "Deployed" }
        ].map((item) => (
          <a
            key={item.key}
            href={pageHref("/improvement-pipeline", { ...listParams, filter: item.key }, "", undefined)}
            className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider ${
              filter === item.key ? "bg-accent text-black" : "text-text hover:bg-panelSoft"
            }`}
          >
            {item.label}
          </a>
        ))}
      </div>

      <ListFilters
        action="/improvement-pipeline"
        params={listParams}
        selects={[
          { name: "projectId", label: "Project", options: projects.map((project) => ({ value: project.id, label: project.name })) },
          { name: "type", label: "Type", options: LIST_SPECS.tasks.types.map((type) => ({ value: type, label: TYPE_LABELS[type as ImprovementTask["type"]] })) }
        ]}
      />

      <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
        <div className="rf-panel p-5">
          <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Improvement Tasks</h2>
          <p className="mb-2 text-xs uppercase tracking-wider text-muted">{total} matching</p>
          <ul className="space-y-2">
            {tasks.length === 0 ? (
              <li>
                <EmptyState title="No Tasks" description="No improvement tasks match this filter." />
              </li>
            ) : (
              tasks.map((task) => (
                <li key={task.id}>
                  <a
                    href={taskHref(task.id)}
                    className={`block border px-3 py-3 text-sm ${
                      selectedTask?.id === task.id ? "border-accent bg-black" : "border-neutral-900 bg-black hover:border-accent"
                    }`}
                  >
                    <p className="font-semibold">
                      {task.sourceSessionId} • {TYPE_LABELS[task.type]}
                      {task.dispatchSessionId ? <WorkflowHistoryLink sessionId={task.dispatchSessionId} className="ml-2" /> : null}
                      {task.type === "playbook_update" && task.status === "queued" ? ` • priority ${getPlaybookProposal(task.proposalId ?? "")?.grade.priority ?? "—"}` : ""}
                    </p>
                    <p className="mt-1 text-muted">{task.description}</p>
                    <p className="mt-1 text-xs uppercase text-muted">{task.status}</p>
                    {requeuedNote(task) ? <p className="mt-1 text-xs text-muted">{requeuedNote(task)}</p> : null}
                  </a>
                </li>
              ))
            )}
          </ul>
          <ListPager path="/improvement-pipeline" params={listParams} page={page} />
        </div>

        <div className="rf-panel p-5">
          <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">Task Detail</h2>
          {!selectedTask ? (
            <p className="mt-3 text-sm text-muted">Select a task to view full details.</p>
          ) : (
            <div className="mt-3 space-y-4 text-sm">
              {hideText ? (
                <p className="border border-neutral-900 bg-black p-3 text-muted">Hidden: the CI log excerpts, run and commit are shown to members of this task&apos;s project only.</p>
              ) : (
                <>
                  <div>
                    <p className="font-medium">Reflection</p>
                    <p className="mt-1 whitespace-pre-wrap border border-neutral-900 bg-black p-3">{selectedTask.reflectionText}</p>
                  </div>
                  <div>
                    <p className="font-medium">Proposed Change</p>
                    <p className="mt-1 whitespace-pre-wrap border border-neutral-900 bg-black p-3 font-mono text-xs text-success">
                      {selectedTask.proposedChange}
                    </p>
                  </div>
                </>
              )}
              {sliceWait ? <p className="text-xs text-muted">{selectedTask.dispatchState === "declined" ? "This task was turned down, so nothing starts it." : sliceWait}</p> : null}
              <TriageDetail task={selectedTask} mayRequeue={Boolean(actions?.requeue)} />
              {selectedTask.type === "playbook_update" ? <PlaybookUpdateDetail task={selectedTask} /> : null}
              <div className="flex flex-wrap gap-2">
                {selectedTask.type === "playbook_update" ? null : selectedTask.autoVerified ? (
                  <p className="border border-success bg-success/10 px-3 py-2 text-xs font-semibold text-success">
                    Auto-Verified Task: moved to deployed automatically.
                  </p>
                ) : actions?.decide ? (
                  <>
                    <form action={updateTaskStatusAction}>
                      <input type="hidden" name="taskId" value={selectedTask.id} />
                      <input type="hidden" name="status" value="deployed" />
                      <PendingSubmitButton pendingLabel="Saving..." className="rf-button-primary">
                        Approve Manual Deployment
                      </PendingSubmitButton>
                    </form>
                    <form action={updateTaskStatusAction}>
                      <input type="hidden" name="taskId" value={selectedTask.id} />
                      <input type="hidden" name="status" value="rejected" />
                      <PendingSubmitButton pendingLabel="Saving..." className="border border-danger px-3 py-2 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black">
                        Reject
                      </PendingSubmitButton>
                    </form>
                  </>
                ) : (
                  <ClosedState
                    task={selectedTask}
                    sessionHref={
                      dispatchSession && scope.memberProjectIds.includes(dispatchSession.projectId)
                        ? `/projects/${encodeURIComponent(dispatchSession.projectId)}/sessions/${encodeURIComponent(dispatchSession.id)}`
                        : undefined
                    }
                  />
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      <FeedbackSlot subjectType="page" subjectId="/improvement-pipeline" pagePath="/improvement-pipeline" />
    </section>
  );
}

/** Why the selected task has no Approve or Reject. */
function ClosedState({ task, sessionHref }: { task: ImprovementTask; sessionHref?: string }) {
  if ((task.status === "approved" || task.status === "testing") && task.dispatchSessionId) {
    const sentence = "This task is being worked on in a session. It is decided there.";
    return (
      <p className="text-xs text-muted">
        {sessionHref ? (
          <a href={sessionHref} className="text-accent">
            {sentence}
          </a>
        ) : (
          sentence
        )}
      </p>
    );
  }
  const sentence =
    task.status === "queued" && task.dispatchState === "planning"
      ? "A plan is being written for this task."
      : task.status === "deployed"
        ? "This task is already deployed."
        : task.status === "rejected"
          ? "This task was rejected."
          : "This task's state cannot be read, so it cannot be changed here.";
  return <p className="text-xs text-muted">{sentence}</p>;
}

/** What queue triage did with a task: its merge and close links (same project only) and any question it is waiting on. */
function TriageDetail({ task, mayRequeue }: { task: ImprovementTask; mayRequeue: boolean }) {
  const projectId = improvementTaskProjectId(task);
  const inProject = (other: ImprovementTask | undefined) => (other && projectId && improvementTaskProjectId(other) === projectId ? other : undefined);
  const linked = (id: string | undefined) => inProject(id ? getImprovementTask(id) : undefined);
  const mergedInto = linked(task.mergedIntoTaskId);
  const closedBy = linked(task.closedAsFixedByTaskId);
  const suspected = linked(task.suspectedFixedByTaskId);
  const question = suspected ? findDecisionByKey(projectId!, `close_task:${task.id}:${suspected.id}`) : undefined;
  const mergedHere = listTasksMergedInto(task.id).filter((other) => inProject(other));
  const link = (other: ImprovementTask) => (
    <a href={`/improvement-pipeline?filter=all&taskId=${other.id}`} className="text-accent">
      {other.id}: {other.description}
    </a>
  );
  if (!mergedInto && !closedBy && !suspected && !mergedHere.length) {
    return null;
  }
  return (
    <div className="space-y-2 border border-neutral-900 bg-black p-3 text-xs text-muted">
      {mergedInto ? <p>Merged as a duplicate into {link(mergedInto)}</p> : null}
      {closedBy ? <p>Closed as already fixed by {link(closedBy)}</p> : null}
      {suspected ? (
        <p>
          Probably already fixed by {link(suspected)}.{" "}
          {question?.status === "open" ? (
            <a href="/dashboard#decisions" className="text-warning">
              Answer the question to close or keep it
            </a>
          ) : null}
        </p>
      ) : null}
      {mergedHere.length ? (
        <div>
          <p>Duplicates merged into this task:</p>
          <ul>
            {mergedHere.map((other) => (
              <li key={other.id}>{link(other)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {mayRequeue ? (
        <form action={updateTaskStatusAction}>
          <input type="hidden" name="taskId" value={task.id} />
          <input type="hidden" name="status" value="queued" />
          <PendingSubmitButton pendingLabel="Saving..." className="rf-button-secondary">
            Requeue
          </PendingSubmitButton>
        </form>
      ) : null}
    </div>
  );
}

function PlaybookUpdateDetail({ task }: { task: ImprovementTask }) {
  const proposal = task.proposalId ? getPlaybookProposal(task.proposalId) : undefined;
  const playbook = proposal ? getPlaybook(proposal.playbookId) : undefined;
  if (!proposal || !playbook) {
    return <p className="text-xs text-muted">The playbook or its proposal no longer exists.</p>;
  }
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        Playbook <a href={`/playbooks/${playbook.id}#proposals`} className="text-accent">{playbook.name}</a>. Nothing changes until a human approves: approving creates a new playbook version authored by this proposal.
      </p>
      <ProposalCard proposal={proposal} outcome={checkProposalOutcome(proposal, (run) => computeRunSignals(run, playbook))} />
      {proposal.status === "pending" ? (
        <div className="space-y-2">
          <form action={approvePlaybookProposalAction}>
            <input type="hidden" name="proposalId" value={proposal.id} />
            <button type="submit" className="rf-button-primary">
              Approve and apply as a new version
            </button>
          </form>
          <form action={rejectPlaybookProposalAction} className="flex gap-2">
            <input type="hidden" name="proposalId" value={proposal.id} />
            <input name="reason" required maxLength={1000} placeholder="Why reject? The reviewer reads this" className="rf-input" />
            <button type="submit" className="border border-danger px-3 py-2 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black">
              Reject
            </button>
          </form>
        </div>
      ) : null}
    </div>
  );
}
