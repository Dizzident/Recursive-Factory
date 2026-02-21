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
        <h1 className="text-2xl font-bold">Improvement Pipeline</h1>
        <p className="text-sm text-muted">Review and manage self-reflection improvements from completed sessions.</p>
      </div>

      {params.toast ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
          Improvement task updated.
        </p>
      ) : null}
      {params.error ? (
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">Unable to apply task update.</p>
      ) : null}

      <div className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-panel p-2">
        {[
          { key: "all", label: "All" },
          { key: "queued", label: "Queued" },
          { key: "testing", label: "Testing" },
          { key: "deployed", label: "Deployed" }
        ].map((item) => (
          <a
            key={item.key}
            href={`/improvement-pipeline?filter=${item.key}`}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${
              filter === item.key ? "bg-accent text-white" : "text-slate-700 hover:bg-slate-100"
            }`}
          >
            {item.label}
          </a>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-[1.2fr,1fr]">
        <div className="rounded-xl border border-slate-200 bg-panel p-5">
          <h2 className="mb-3 text-lg font-semibold">Improvement Tasks</h2>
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
                    className={`block rounded-md border px-3 py-3 text-sm ${
                      selectedTask?.id === task.id ? "border-accent bg-cyan-50" : "border-slate-200 bg-slate-50 hover:bg-slate-100"
                    }`}
                  >
                    <p className="font-semibold">
                      {task.sourceSessionId} • {task.type === "scaffolding_update" ? "Scaffolding" : "Code"}
                    </p>
                    <p className="mt-1 text-slate-700">{task.description}</p>
                    <p className="mt-1 text-xs uppercase text-muted">{task.status}</p>
                  </a>
                </li>
              ))
            )}
          </ul>
        </div>

        <div className="rounded-xl border border-slate-200 bg-panel p-5">
          <h2 className="text-lg font-semibold">Task Detail</h2>
          {!selectedTask ? (
            <p className="mt-3 text-sm text-muted">Select a task to view full details.</p>
          ) : (
            <div className="mt-3 space-y-4 text-sm">
              <div>
                <p className="font-medium">Reflection</p>
                <p className="mt-1 whitespace-pre-wrap rounded-md bg-slate-100 p-3">{selectedTask.reflectionText}</p>
              </div>
              <div>
                <p className="font-medium">Proposed Change</p>
                <p className="mt-1 whitespace-pre-wrap rounded-md bg-slate-900 p-3 font-mono text-xs text-emerald-300">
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
                      <button type="submit" className="rounded-md bg-accent px-3 py-2 text-xs font-semibold text-white">
                        Approve Manual Deployment
                      </button>
                    </form>
                    <form action={updateTaskStatusAction}>
                      <input type="hidden" name="taskId" value={selectedTask.id} />
                      <input type="hidden" name="status" value="rejected" />
                      <button type="submit" className="rounded-md border border-red-300 px-3 py-2 text-xs font-semibold text-red-700">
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
