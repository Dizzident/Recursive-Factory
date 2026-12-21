import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ClaudeChat } from "@/app/components/claude-chat";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { SessionStatusBadge } from "@/components/status-badge";
import { requireProjectAccess } from "@/lib/access-control";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import {
  getAgentById,
  getProjectById,
  getSessionById,
  listRepositoriesForProject,
  setSessionPlan,
  transitionSessionStatus
} from "@/lib/mock-db";
import { parsePlanSummary } from "@/lib/session-sim";

const logger = getLogger("action.session-runner");
const SETTABLE_STATUSES = ["refining", "approved", "executing", "completed", "failed"] as const;
type SettableStatus = (typeof SETTABLE_STATUSES)[number];

function sessionPath(projectId: string, sessionId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

async function proposePlanAction(formData: FormData) {
  "use server";

  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const refinement = String(formData.get("refinement") || "").trim();
  const basePath = sessionPath(projectId, sessionId);

  const requestLog = logRequestStart(logger, {
    route: "/projects/[projectId]/sessions/[sessionId]#proposePlan",
    method: "POST",
    projectId,
    sessionId
  });
  // Server actions are public endpoints: authorize here, not only in the page render.
  const user = await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const session = getSessionById(sessionId);
  if (!project || !session || session.projectId !== projectId) {
    logRequestEnd(logger, requestLog, 404, { userId: user.id });
    notFound();
  }
  if (session.status !== "refining" && session.status !== "pending_input") {
    logRequestEnd(logger, requestLog, 409, { userId: user.id, sessionStatus: session.status });
    redirect(basePath);
  }

  const repositories = listRepositoriesForProject(projectId);
  const linkedRepositoryNames = (session.context?.linkedRepositoryIds ?? [])
    .map((id) => repositories.find((repository) => repository.id === id)?.name)
    .filter((name): name is string => Boolean(name));
  const linkedSessionPrompts = (session.context?.linkedSessionIds ?? [])
    .map((id) => getSessionById(id))
    .filter((linked): linked is NonNullable<typeof linked> => Boolean(linked) && linked?.projectId === projectId)
    .map((linked) => ({ id: linked.id, prompt: linked.initialPrompt }));
  const agent = getAgentById(session.agentId);

  let result: Awaited<ReturnType<typeof generateSessionPlan>>;
  try {
    result = await generateSessionPlan({
      projectId,
      projectName: project.name,
      prompt: session.initialPrompt,
      refinement,
      agent,
      context: session.context,
      linkedRepositoryNames,
      linkedSessionPrompts,
      rejectedPlan: session.plan || undefined,
      requestId: requestLog.requestId,
      sessionId
    });
  } catch (error) {
    logRequestError(logger, requestLog, error, { userId: user.id });
    result = { ok: false, reason: "Plan generation failed unexpectedly.", authUnavailable: false };
  }

  if (!result.ok) {
    logRequestEnd(logger, requestLog, 502, { userId: user.id, reason: result.reason, authUnavailable: result.authUnavailable });
    const params = new URLSearchParams({ planError: result.reason, draft: refinement });
    if (result.authUnavailable) {
      params.set("planAuth", "1");
    }
    redirect(`${basePath}?${params.toString()}`);
  }

  setSessionPlan(sessionId, result.planText, { summary: result.summary, refinement });
  logRequestEnd(logger, requestLog, 200, { userId: user.id, planSteps: result.plan.steps.length });
  redirect(basePath);
}

async function setStatusAction(formData: FormData) {
  "use server";

  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const status = String(formData.get("status") || "");
  const errorSummary = String(formData.get("errorSummary") || "").trim();
  const basePath = sessionPath(projectId, sessionId);

  const requestLog = logRequestStart(logger, {
    route: "/projects/[projectId]/sessions/[sessionId]#setStatus",
    method: "POST",
    projectId,
    sessionId
  });
  const user = await requireProjectAccess(projectId);
  const session = getSessionById(sessionId);
  if (!session || session.projectId !== projectId) {
    logRequestEnd(logger, requestLog, 404, { userId: user.id });
    notFound();
  }
  if (!SETTABLE_STATUSES.includes(status as SettableStatus)) {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, status });
    redirect(basePath);
  }

  transitionSessionStatus(sessionId, status as SettableStatus, { errorSummary });
  logRequestEnd(logger, requestLog, 200, { userId: user.id, status });
  redirect(basePath);
}

export default async function SessionRunnerPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string; sessionId: string }>;
  searchParams: Promise<{ planError?: string; planAuth?: string; draft?: string }>;
}) {
  const { projectId, sessionId } = await params;
  const { planError, planAuth, draft } = await searchParams;
  const user = await requireProjectAccess(projectId);
  const project = getProjectById(projectId);
  const session = getSessionById(sessionId);

  if (!project || !session || session.projectId !== projectId) {
    notFound();
  }

  const agent = getAgentById(session.agentId);
  const canViewFullLog = user.role === "power_user" || user.role === "admin";
  const planSummary = session.planSummary ?? parsePlanSummary(session.plan);
  const canManageClaudeLogin = user.role === "power_user" || user.role === "admin";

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

            {planError ? (
              <div role="alert" className="border-l-4 border-danger bg-panel p-4 text-sm">
                <p className="font-semibold uppercase tracking-wider text-danger">Plan Generation Failed</p>
                <p className="mt-1 text-danger">{planError}</p>
                {planAuth ? (
                  canManageClaudeLogin ? (
                    <Link href={`/projects/${projectId}/claude-login`} className="mt-2 inline-block text-accent">
                      Sign in to Claude for this project
                    </Link>
                  ) : (
                    <p className="mt-2 text-muted">Ask an admin or power user to sign in to Claude for this project.</p>
                  )
                ) : null}
              </div>
            ) : null}

            <form action={proposePlanAction} className="space-y-3">
              <input type="hidden" name="projectId" value={projectId} />
              <input type="hidden" name="sessionId" value={sessionId} />
              <label className="block text-xs uppercase tracking-wider text-accentAlt">
                Refinement Response
                <textarea
                  name="refinement"
                  rows={4}
                  defaultValue={draft ?? session.refinement ?? ""}
                  placeholder="Use Next.js, no new repos, maintain existing coding standards."
                  className="rf-input mt-2 border-accentAlt"
                />
              </label>
              <PendingSubmitButton pendingLabel="Generating Plan…" className="rf-button-primary bg-accentAlt text-black">
                Propose Plan
              </PendingSubmitButton>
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
