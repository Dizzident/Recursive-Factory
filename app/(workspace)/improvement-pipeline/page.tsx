import { WorkflowHistoryLink } from "@/components/workflow-history-link";
import { requireRole } from "@/lib/auth";
import { EmptyState } from "@/components/empty-state";
import { ProposalCard } from "@/components/playbook-loop-panels";
import { findDecisionByKey, getImprovementTask, improvementTaskProjectId, getPlaybook, getPlaybookProposal, listImprovementTasks } from "@/lib/mock-db";
import { compareProposalOutcome } from "@/lib/playbooks/proposals";
import { computeRunSignals } from "@/lib/playbooks/signals";
import type { ImprovementTask } from "@/lib/types";
import { approvePlaybookProposalAction, rejectPlaybookProposalAction, updateTaskStatusAction } from "./actions";

/** Pending playbook updates first, highest priority first; everything else keeps its order. */
function sortTasks(tasks: ImprovementTask[]): ImprovementTask[] {
  const priority = (task: ImprovementTask) => (task.type === "playbook_update" && task.status === "queued" ? (getPlaybookProposal(task.proposalId ?? "")?.grade.priority ?? 0) : -1);
  return [...tasks].sort((a, b) => priority(b) - priority(a));
}

const TYPE_LABELS: Record<ImprovementTask["type"], string> = { scaffolding_update: "Scaffolding", application_update: "Code", playbook_update: "Playbook", documentation_update: "Docs" };

export default async function ImprovementPipelinePage({
  searchParams
}: {
  searchParams: Promise<{
    filter?: "all" | "queued" | "testing" | "deployed";
    taskId?: string;
    error?: string;
    toast?: string;
  }>;
}) {
  await requireRole(["power_user", "admin"]);
  const params = await searchParams;
  const filter = params.filter ?? "all";
  const tasks = sortTasks(listImprovementTasks(filter));
  const selectedTask = params.taskId ? getImprovementTask(params.taskId) : tasks[0];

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
      {params.error ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {params.error === "use_proposal_actions" ? "Playbook updates are approved or rejected through their proposal." : params.error === "invalid_update" ? "Unable to apply task update." : params.error}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2 border border-accent bg-panel p-2">
        {[
          { key: "all", label: "All" },
          { key: "queued", label: "Queued" },
          { key: "testing", label: "Testing" },
          { key: "deployed", label: "Deployed" }
        ].map((item) => (
          <a
            key={item.key}
            href={`/improvement-pipeline?filter=${item.key}`}
            className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider ${
              filter === item.key ? "bg-accent text-black" : "text-text hover:bg-panelSoft"
            }`}
          >
            {item.label}
          </a>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
        <div className="rf-panel p-5">
          <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Improvement Tasks</h2>
          <ul className="space-y-2">
            {tasks.length === 0 ? (
              <li>
                <EmptyState title="No Tasks" description="No improvement tasks match this filter." />
              </li>
            ) : (
              tasks.map((task) => (
                <li key={task.id}>
                  <a
                    href={`/improvement-pipeline?filter=${filter}&taskId=${task.id}`}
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
                  </a>
                </li>
              ))
            )}
          </ul>
        </div>

        <div className="rf-panel p-5">
          <h2 className="text-lg font-semibold uppercase tracking-wider text-accent">Task Detail</h2>
          {!selectedTask ? (
            <p className="mt-3 text-sm text-muted">Select a task to view full details.</p>
          ) : (
            <div className="mt-3 space-y-4 text-sm">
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
              <TriageDetail task={selectedTask} />
              {selectedTask.type === "playbook_update" ? <PlaybookUpdateDetail task={selectedTask} /> : null}
              <div className="flex flex-wrap gap-2">
                {selectedTask.type === "playbook_update" ? null : selectedTask.autoVerified ? (
                  <p className="rounded-md bg-emerald-100 px-3 py-2 text-xs font-semibold text-emerald-700">
                    Auto-Verified Task: moved to deployed automatically.
                  </p>
                ) : (
                  <>
                    <form action={updateTaskStatusAction}>
                      <input type="hidden" name="taskId" value={selectedTask.id} />
                      <input type="hidden" name="status" value="deployed" />
                      <button type="submit" className="rf-button-primary">
                        Approve Manual Deployment
                      </button>
                    </form>
                    <form action={updateTaskStatusAction}>
                      <input type="hidden" name="taskId" value={selectedTask.id} />
                      <input type="hidden" name="status" value="rejected" />
                      <button type="submit" className="border border-danger px-3 py-2 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black">
                        Reject
                      </button>
                    </form>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/** What queue triage did with a task: its merge and close links (same project only) and any question it is waiting on. */
function TriageDetail({ task }: { task: ImprovementTask }) {
  const projectId = improvementTaskProjectId(task);
  const inProject = (other: ImprovementTask | undefined) => (other && projectId && improvementTaskProjectId(other) === projectId ? other : undefined);
  const linked = (id: string | undefined) => inProject(id ? getImprovementTask(id) : undefined);
  const mergedInto = linked(task.mergedIntoTaskId);
  const closedBy = linked(task.closedAsFixedByTaskId);
  const suspected = linked(task.suspectedFixedByTaskId);
  const question = suspected ? findDecisionByKey(projectId!, `close_task:${task.id}:${suspected.id}`) : undefined;
  const mergedHere = listImprovementTasks("all").filter((other) => other.mergedIntoTaskId === task.id && inProject(other));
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
      {task.mergedIntoTaskId || task.closedAsFixedByTaskId ? (
        <form action={updateTaskStatusAction}>
          <input type="hidden" name="taskId" value={task.id} />
          <input type="hidden" name="status" value="queued" />
          <button type="submit" className="rf-button-secondary">
            Requeue
          </button>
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
      <ProposalCard proposal={proposal} outcome={compareProposalOutcome(proposal, (run) => computeRunSignals(run, playbook))} />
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
