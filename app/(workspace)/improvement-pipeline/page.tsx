import { requireRole } from "@/lib/auth";
import { EmptyState } from "@/components/empty-state";
import { getImprovementTask, listImprovementTasks, updateImprovementTaskStatus } from "@/lib/mock-db";
import { redirect } from "next/navigation";

async function updateTaskStatusAction(formData: FormData) {
  "use server";

  const taskId = String(formData.get("taskId") || "");
  const status = String(formData.get("status") || "") as "queued" | "testing" | "approved" | "deployed" | "rejected";

  if (!taskId || !status) {
    redirect("/improvement-pipeline?error=invalid_update");
  }

  updateImprovementTaskStatus(taskId, status);
  redirect(`/improvement-pipeline?taskId=${taskId}&filter=all&toast=task_updated`);
}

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
  const tasks = listImprovementTasks(filter);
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
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Unable to apply task update.</p>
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

      <div className="grid gap-4 lg:grid-cols-[1.2fr,1fr]">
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
                      {task.sourceSessionId} • {task.type === "scaffolding_update" ? "Scaffolding" : "Code"}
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
              <div className="flex flex-wrap gap-2">
                {selectedTask.autoVerified ? (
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
