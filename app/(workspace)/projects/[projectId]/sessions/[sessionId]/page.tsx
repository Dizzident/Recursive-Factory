import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ProjectSubNav } from "@/components/project-sub-nav";
import { SessionStatusBadge } from "@/components/status-badge";
import { requireProjectAccess } from "@/lib/access-control";
import { getAgentById, getProjectById, getSessionById, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { buildSessionPlan, parsePlanSummary, sampleExecutionLogs } from "@/lib/session-sim";

async function proposePlanAction(formData: FormData) {
  "use server";

  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const refinement = String(formData.get("refinement") || "").trim();
  const prompt = String(formData.get("initialPrompt") || "").trim();

  if (!projectId || !sessionId || !prompt) {
    redirect(`/projects/${projectId}/sessions/${sessionId}`);
  }

  const plan = buildSessionPlan({ prompt, refinement }).planText;

  setSessionPlan(sessionId, plan);
  redirect(`/projects/${projectId}/sessions/${sessionId}`);
}

async function setStatusAction(formData: FormData) {
  "use server";

  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const status = String(formData.get("status") || "") as "refining" | "approved" | "executing" | "completed" | "failed";
  const errorSummary = String(formData.get("errorSummary") || "").trim();

  if (!projectId || !sessionId || !status) {
    redirect(`/projects/${projectId}/sessions/${sessionId}`);
  }

  transitionSessionStatus(sessionId, status, { errorSummary });
  redirect(`/projects/${projectId}/sessions/${sessionId}`);
}

export default async function SessionRunnerPage({
  params
}: {
  params: Promise<{ projectId: string; sessionId: string }>;
}) {
  const { projectId, sessionId } = await params;
  const user = await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const session = getSessionById(sessionId);

  if (!project || !session || session.projectId !== projectId) {
    notFound();
  }

  const agent = getAgentById(session.agentId);
  const canViewFullLog = user.role === "power_user" || user.role === "admin";
  const planSummary = parsePlanSummary(session.plan);

  return (
    <section className="space-y-6">
      <div className="text-sm text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Session {session.id}
      </div>

      <ProjectSubNav projectId={projectId} active="sessions" />

      <header className="rounded-xl border border-slate-200 bg-panel p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold">{agent?.name ?? "Unknown Agent"}</h1>
            <p className="text-sm text-muted">Session ID: {session.id}</p>
          </div>
          <div className="flex items-center gap-3">
            <SessionStatusBadge status={session.status} />
            {canViewFullLog ? (
              <a
                href={session.logFilePath}
                target="_blank"
                rel="noreferrer"
                className="rounded-md border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50"
              >
                View Full Log
              </a>
            ) : null}
          </div>
        </div>
      </header>

      {session.status === "completed" ? (
        <div className="rounded-xl border border-teal-200 bg-teal-50 p-4">
          <p className="font-semibold text-teal-800">Session Completed</p>
          <Link href={`/projects/${projectId}/docs`} className="text-sm font-medium text-accent">
            View Generated Documentation
          </Link>
        </div>
      ) : null}

      {session.status === "failed" ? (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4">
          <p className="font-semibold text-red-800">Session Failed</p>
          <p className="text-sm text-red-700">{session.plan.includes("Failure:") ? session.plan.split("Failure:")[1]?.trim() : "Execution error occurred."}</p>
        </div>
      ) : null}

      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        {(session.status === "refining" || session.status === "pending_input") && (
          <div className="space-y-5">
            <div className="space-y-3 text-sm">
              <div className="rounded-md bg-slate-100 p-3">
                <p className="font-semibold">User</p>
                <p>{session.initialPrompt}</p>
              </div>
              <div className="rounded-md bg-cyan-50 p-3">
                <p className="font-semibold">Agent</p>
                <p>
                  I will refine requirements first. Please confirm constraints, stack preferences, and whether repository creation is
                  required.
                </p>
              </div>
            </div>

            <form action={proposePlanAction} className="space-y-3">
              <input type="hidden" name="projectId" value={projectId} />
              <input type="hidden" name="sessionId" value={sessionId} />
              <input type="hidden" name="initialPrompt" value={session.initialPrompt} />
              <label className="block text-sm font-medium">
                Refinement Response
                <textarea
                  name="refinement"
                  rows={4}
                  placeholder="Use Next.js, no new repos, maintain existing coding standards."
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
                />
              </label>
              <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:opacity-90">
                Propose Plan
              </button>
            </form>
          </div>
        )}

        {session.status === "approved" && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Plan Approval</h2>
            <div className="grid gap-3 md:grid-cols-3">
              <div className="rounded-md bg-slate-50 p-3 text-sm">
                <p className="text-xs uppercase text-muted">Create Repositories</p>
                <p className="text-xl font-semibold">{planSummary.createRepos}</p>
              </div>
              <div className="rounded-md bg-slate-50 p-3 text-sm">
                <p className="text-xs uppercase text-muted">Modify Files</p>
                <p className="text-xl font-semibold">{planSummary.modifyFiles}</p>
              </div>
              <div className="rounded-md bg-slate-50 p-3 text-sm">
                <p className="text-xs uppercase text-muted">Run Test Suites</p>
                <p className="text-xl font-semibold">{planSummary.runTests}</p>
              </div>
            </div>
            <pre className="overflow-x-auto rounded-md bg-slate-900 p-4 text-sm text-slate-100">{session.plan}</pre>
            <div className="flex gap-3">
              <form action={setStatusAction}>
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="executing" />
                <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:opacity-90">
                  Approve
                </button>
              </form>
              <form action={setStatusAction}>
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="refining" />
                <button type="submit" className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50">
                  Reject
                </button>
              </form>
            </div>
          </div>
        )}

        {session.status === "executing" && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Execution Mode</h2>
            <div className="h-64 overflow-y-auto rounded-md bg-slate-900 p-4 text-sm text-emerald-300">
              {sampleExecutionLogs(session.initialPrompt).map((line) => (
                <p key={line} className="font-mono">
                  {line}
                </p>
              ))}
            </div>
            <div className="flex flex-wrap gap-3">
              <form action={setStatusAction}>
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="completed" />
                <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:opacity-90">
                  Mark Completed
                </button>
              </form>
              <form action={setStatusAction} className="flex flex-wrap items-center gap-2">
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="failed" />
                <input
                  type="text"
                  name="errorSummary"
                  placeholder="Critical error summary"
                  className="rounded-md border border-slate-300 px-3 py-2 text-sm"
                />
                <button type="submit" className="rounded-md border border-red-300 px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50">
                  Mark Failed
                </button>
              </form>
            </div>
          </div>
        )}

        {(session.status === "completed" || session.status === "failed") && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Session Summary</h2>
            <p className="text-sm text-muted">Reflection hook output:</p>
            <pre className="whitespace-pre-wrap rounded-md bg-slate-100 p-4 text-sm text-slate-700">
              {session.reflectionData ?? "No reflection data captured."}
            </pre>
          </div>
        )}
      </div>
    </section>
  );
}
