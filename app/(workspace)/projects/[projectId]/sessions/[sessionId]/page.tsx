import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ClaudeChat } from "@/app/components/claude-chat";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { SessionStatusBadge } from "@/components/status-badge";
import { requireProjectAccess } from "@/lib/access-control";
import { getAgentById, getProjectById, getSessionById, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { buildSessionPlan, parsePlanSummary } from "@/lib/session-sim";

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
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Session {session.id}
      </div>

      <ProjectSubNav projectId={projectId} active="sessions" />

      <header className="rf-panel p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold uppercase tracking-wider text-accentAlt">{agent?.name ?? "Unknown Agent"}</h1>
            <p className="text-xs text-muted">Session ID: {session.id}</p>
          </div>
          <div className="flex items-center gap-3">
            <SessionStatusBadge status={session.status} />
            {canViewFullLog ? (
              <a
                href={session.logFilePath}
                target="_blank"
                rel="noreferrer"
                className="border border-accentAlt px-3 py-1.5 text-xs uppercase tracking-wider text-accentAlt hover:bg-accentAlt hover:text-black"
              >
                View Full Log
              </a>
            ) : null}
          </div>
        </div>
      </header>

      {session.status === "completed" ? (
        <div className="border-l-4 border-success bg-panel p-4">
          <p className="font-semibold uppercase tracking-wider text-success">Session Completed</p>
          <p className="mt-1 text-sm text-muted">This session can be resumed for follow-up prompts.</p>
          <form action={setStatusAction} className="mt-3">
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="sessionId" value={sessionId} />
            <input type="hidden" name="status" value="executing" />
            <button type="submit" className="rf-button-secondary border-success text-success hover:bg-success">
              Resume Session
            </button>
          </form>
          <Link href={`/projects/${projectId}/docs`} className="text-sm font-medium text-accent">
            View Generated Documentation
          </Link>
        </div>
      ) : null}

      {session.status === "failed" ? (
        <div className="border-l-4 border-danger bg-panel p-4">
          <p className="font-semibold uppercase tracking-wider text-danger">Session Failed</p>
          <p className="text-sm text-danger">{session.plan.includes("Failure:") ? session.plan.split("Failure:")[1]?.trim() : "Execution error occurred."}</p>
          <form action={setStatusAction} className="mt-3">
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="sessionId" value={sessionId} />
            <input type="hidden" name="status" value="executing" />
            <button type="submit" className="rf-button-secondary border-danger text-danger hover:bg-danger">
              Retry Session
            </button>
          </form>
        </div>
      ) : null}

      <div className="rf-panel p-6">
        {session.context ? (
          <div className="mb-6 border border-neutral-900 bg-black p-4 text-xs">
            <p className="mb-2 uppercase tracking-wider text-accentAlt">Session Context</p>
            <p className="text-muted">
              Parent repo history: {session.context.includeParentRepositoryHistory ? "on" : "off"} • Dependent services:{" "}
              {session.context.analyzeDependentServices ? "on" : "off"} • Docs sync:{" "}
              {session.context.fetchLatestDocumentation ? "on" : "off"} • External API:{" "}
              {session.context.enableExternalApiAccess ? "on" : "off"}
            </p>
            <p className="mt-2 text-muted">
              Linked sessions: {session.context.linkedSessionIds.length ? session.context.linkedSessionIds.join(", ") : "none"} • Linked repos:{" "}
              {session.context.linkedRepositoryIds.length ? session.context.linkedRepositoryIds.join(", ") : "none"}
            </p>
          </div>
        ) : null}

        {(session.status === "refining" || session.status === "pending_input") && (
          <div className="space-y-5">
            <div className="space-y-3 text-sm">
              <div className="border border-accentAlt bg-black p-3">
                <p className="font-semibold uppercase text-accentAlt">User</p>
                <p>{session.initialPrompt}</p>
              </div>
              <div className="border border-accentAlt bg-panel p-3">
                <p className="font-semibold uppercase text-success">Agent</p>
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
              <label className="block text-xs uppercase tracking-wider text-accentAlt">
                Refinement Response
                <textarea
                  name="refinement"
                  rows={4}
                  placeholder="Use Next.js, no new repos, maintain existing coding standards."
                  className="rf-input mt-2 border-accentAlt"
                />
              </label>
              <button type="submit" className="rf-button-primary bg-accentAlt text-black">
                Propose Plan
              </button>
            </form>
          </div>
        )}

        {session.status === "approved" && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Plan Approval</h2>
            <div className="grid gap-3 md:grid-cols-3">
              <div className="border border-accentAlt bg-black p-3 text-sm">
                <p className="text-xs uppercase text-muted">Create Repositories</p>
                <p className="text-xl font-semibold">{planSummary.createRepos}</p>
              </div>
              <div className="border border-accentAlt bg-black p-3 text-sm">
                <p className="text-xs uppercase text-muted">Modify Files</p>
                <p className="text-xl font-semibold">{planSummary.modifyFiles}</p>
              </div>
              <div className="border border-accentAlt bg-black p-3 text-sm">
                <p className="text-xs uppercase text-muted">Run Test Suites</p>
                <p className="text-xl font-semibold">{planSummary.runTests}</p>
              </div>
            </div>
            <pre className="overflow-x-auto border border-accentAlt bg-black p-4 text-sm text-text">{session.plan}</pre>
            <div className="flex gap-3">
              <form action={setStatusAction}>
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="executing" />
                <button type="submit" className="rf-button-primary bg-accentAlt">
                  Approve
                </button>
              </form>
              <form action={setStatusAction}>
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="refining" />
                <button type="submit" className="rf-button-secondary border-accentAlt text-accentAlt hover:bg-accentAlt">
                  Reject
                </button>
              </form>
            </div>
          </div>
        )}

        {(session.status === "executing" || session.status === "completed" || session.status === "failed") && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Live Claude Session</h2>
            <ClaudeChat projectId={projectId} appSessionId={session.id} />
            <div className="flex flex-wrap gap-3">
              <form action={setStatusAction}>
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="completed" />
                <button type="submit" className="rf-button-primary bg-success">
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
                  className="rf-input border-danger"
                />
                <button type="submit" className="border border-danger px-4 py-2 text-xs font-bold uppercase tracking-wider text-danger hover:bg-danger hover:text-black">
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
            <pre className="whitespace-pre-wrap border border-neutral-900 bg-black p-4 text-sm text-muted">
              {session.reflectionData ?? "No reflection data captured."}
            </pre>
          </div>
        )}
      </div>
    </section>
  );
}
