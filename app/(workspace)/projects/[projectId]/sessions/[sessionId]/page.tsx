import Link from "next/link";
import { notFound } from "next/navigation";

import { ClaudeChat } from "@/app/components/claude-chat";
import { AutoRefresh } from "@/components/auto-refresh";
import { FeedbackSlot, isRecent } from "@/components/feedback-slot";
import { PausedConversationsBanner } from "@/components/paused-conversations-banner";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { WorkflowHistoryLink } from "@/components/workflow-history-link";
import { SessionStatusBadge } from "@/components/status-badge";
import { requireProjectAccess } from "@/lib/access-control";
import { listPausedConversations } from "@/lib/agent-host/paused";
import { REJECTION_HOLD_MS } from "@/lib/autonomy/dispatcher";
import { describeModelUse } from "@/lib/claude/models";
import { canRetryIntegration } from "@/lib/integration";
import { isPlanJobActive } from "@/lib/plan-job";
import { getParentRepositoryByProjectId, getProjectById, getSessionById } from "@/lib/mock-db";
import { MODEL_REFUSED, modelsPageFor, roleModelHold } from "@/lib/role-models";
import { CLOSED_SENTENCES, END_SENTENCES, formatSeconds, INTEGRATION_STATUS_LABELS, shownEndReason } from "@/lib/session-status";
import { parsePlanSummary } from "@/lib/session-sim";
import { sessionStepSentence } from "@/lib/session-step";
import type { Session } from "@/lib/types";
import { proposePlanAction, pushSessionBranchAction, retryIntegrationAction, retryReflectionAction, setStatusAction } from "./actions";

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

  const paused = await listPausedConversations(projectId, { appSessionId: session.id });
  const canViewFullLog = user.role === "power_user" || user.role === "admin";
  const planSummary = session.planSummary ?? parsePlanSummary(session.plan);
  const canManageClaudeLogin = user.role === "power_user" || user.role === "admin";
  const planJob = session.planJob;
  const planning = isPlanJobActive(session);
  // A plan the app closed before it started: nothing ran, so there is nothing to retry, chat with, mark or reflect on.
  const closed = session.closedReason;
  // Rejected or stopped on purpose: stored as failed, but nothing went wrong.
  const ended = shownEndReason(session);
  const reflectionInProgress = session.reflectionStatus === "pending" || session.reflectionStatus === "running";
  // Feedback check-in: a just-finished session, or a plan that was just proposed.
  const finishedNow = !closed && (session.status === "completed" || session.status === "failed") && isRecent(session.updatedAt);
  // In an approved session, the case where releaseRejectedSession (lib/autonomy/dispatcher.ts) closes it on "Reject".
  const rejectCloses = Boolean(session.dispatchedTaskIds?.length);
  const planProposedNow = session.status === "refining" && Boolean(session.plan) && isRecent(session.updatedAt);
  const feedbackSubject = planProposedNow && !finishedNow ? ("plan" as const) : ("session" as const);
  const feedbackPromptKey = finishedNow ? session.status : planProposedNow ? "proposed" : undefined;
  const modelHold = roleModelHold(projectId, "builder");
  const stepSentence = sessionStepSentence(session);

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> /{" "}
        <Link href={`/projects/${projectId}`}>{project.name}</Link> / Session {session.id}
      </div>

      <ProjectSubNav projectId={projectId} active="sessions" />
      <WorkflowHistoryLink sessionId={sessionId} />

      <PausedConversationsBanner projectId={projectId} conversations={paused} refresh={paused.length > 0 || session.status === "executing"} />

      <FeedbackSlot
        subjectType={feedbackSubject}
        subjectId={session.id}
        projectId={session.projectId}
        pagePath={`/projects/${projectId}/sessions/${session.id}`}
        promptKey={feedbackPromptKey}
      />

      <header className="rf-panel p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 wrap-break-word">
            <h1 className="text-2xl font-bold uppercase tracking-wider text-accentAlt">Session</h1>
            <p className="text-xs text-muted">Session ID: {session.id}</p>
            {stepSentence ? <p className="mt-2 text-sm text-text">{stepSentence}</p> : null}
            {session.planModel ? <p className="mt-1 text-xs text-muted">Planned with {describeModelUse(session.planModel)}.</p> : null}
            {session.agentModel ? <p className="mt-1 text-xs text-muted">Built with {describeModelUse(session.agentModel)}.</p> : null}
          </div>
          <div className="flex items-center gap-3">
            <SessionStatusBadge status={session.status} closedReason={closed} endReason={session.endReason} />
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

      {closed ? (
        <div className="border-l-4 border-neutral-700 bg-panel p-4">
          <p className="text-sm text-muted">{CLOSED_SENTENCES[closed]}</p>
        </div>
      ) : null}

      {ended ? (
        <div className="border-l-4 border-neutral-700 bg-panel p-4">
          <p className="text-sm text-muted">{END_SENTENCES[ended]}</p>
          <form action={setStatusAction} className="mt-3">
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="sessionId" value={sessionId} />
            <input type="hidden" name="status" value="executing" />
            <button type="submit" className="rf-button-secondary">
              Retry Session
            </button>
          </form>
        </div>
      ) : null}

      {session.status === "failed" && !closed && !ended ? (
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

      {session.status === "approved" && session.waitReason ? (
        <div role="status" className="border-l-4 border-warning bg-panel p-4 text-sm">
          <p className="font-semibold uppercase tracking-wider text-warning">Waiting to start</p>
          <p className="mt-1 text-muted">{session.waitReason}</p>
        </div>
      ) : null}

      {session.status === "executing" && session.agentTurn?.subtype === MODEL_REFUSED ? (
        <div role="alert" className="border-l-4 border-danger bg-panel p-4 text-sm">
          <p className="font-semibold uppercase tracking-wider text-danger">Model Refused</p>
          <p className="mt-1 text-danger">{modelHold ?? "The model was refused. Another one is set now, and the session goes on with it shortly."}</p>
          {modelHold ? (
            canManageClaudeLogin ? (
              <Link href={modelsPageFor(projectId)} className="mt-2 inline-block text-accent">
                Open Models and Effort
              </Link>
            ) : (
              <p className="mt-2 text-muted">Ask an admin or power user to choose another model.</p>
            )
          ) : null}
        </div>
      ) : null}

      {session.integrationState ? <IntegrationPanel session={session} /> : null}

      {session.dependencyInstall ? (
        <p className={`text-xs ${session.dependencyInstall.outcome === "failed" ? "text-danger" : "text-muted"}`}>
          Dependency install (npm ci) {session.dependencyInstall.outcome === "failed" ? "failed" : "succeeded"} after {formatSeconds(session.dependencyInstall.durationMs)}.
          {session.dependencyInstall.outcome === "failed" && session.status !== "completed" ? " Ask the agent in this session to run npm ci and fix what it reports." : ""}
        </p>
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

        {session.status === "refining" && (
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

            {planning ? (
              <div role="status" className="border border-neutral-900 bg-black p-4 text-sm text-muted">
                <AutoRefresh />
                <p className="animate-pulse text-accent">{planJob!.state === "queued" ? "Waiting in the planning queue" : "Generating plan"}</p>
                <p className="mt-1 text-xs">The owners are consulted and the plan is written in the background. You can leave this page.</p>
              </div>
            ) : null}

            {planJob?.state === "failed" ? (
              <div role="alert" className="border-l-4 border-danger bg-panel p-4 text-sm">
                <p className="font-semibold uppercase tracking-wider text-danger">Plan Generation Failed</p>
                <p className="mt-1 text-danger">{planJob.error}</p>
                {planJob.authUnavailable ? (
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
                  readOnly={planning}
                  defaultValue={planJob?.refinement ?? session.refinement ?? ""}
                  placeholder="Use Next.js, no new repos, maintain existing coding standards."
                  className="rf-input mt-2 border-accentAlt"
                />
              </label>
              <PendingSubmitButton pendingLabel="Queuing Plan…" disabled={planning} className="rf-button-primary bg-accentAlt text-black">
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
            <div className="flex flex-wrap items-center gap-3">
              <form action={setStatusAction}>
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="executing" />
                <button type="submit" className="rf-button-primary bg-accentAlt">
                  Approve
                </button>
              </form>
              <form action={setStatusAction} className="flex flex-wrap items-center gap-3">
                <input type="hidden" name="projectId" value={projectId} />
                <input type="hidden" name="sessionId" value={sessionId} />
                <input type="hidden" name="status" value="refining" />
                {rejectCloses ? (
                  <>
                    <PendingSubmitButton
                      pendingLabel="Rejecting…"
                      aria-describedby="reject-warning"
                      className="rf-button-secondary border-danger text-danger not-disabled:hover:bg-danger"
                    >
                      Reject and Close Session
                    </PendingSubmitButton>
                    <p id="reject-warning" className="text-xs text-muted">
                      Rejecting closes this session, and it will show as Rejected. Its tasks go back to the queue and are not planned again for{" "}
                      {REJECTION_HOLD_MS / 3_600_000} hours.
                    </p>
                  </>
                ) : (
                  <button type="submit" className="rf-button-secondary border-accentAlt text-accentAlt hover:bg-accentAlt">
                    Reject
                  </button>
                )}
              </form>
            </div>
          </div>
        )}

        {!closed && (session.status === "executing" || session.status === "completed" || session.status === "failed") && (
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
              {ended ? null : (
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
              )}
            </div>
          </div>
        )}

        {!closed && (session.status === "completed" || session.status === "failed") && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Session Summary</h2>
            {session.status === "completed" ? <BranchPushPanel projectId={projectId} sessionId={sessionId} /> : null}
            <p className="text-sm text-muted">Reflection hook output:</p>
            {reflectionInProgress ? (
              <div className="border border-neutral-900 bg-black p-4 text-sm text-muted" aria-live="polite">
                <AutoRefresh />
                <p className="animate-pulse text-accent">
                  {session.reflectionStatus === "running" ? "Agent is reflecting on this session…" : "Reflection queued…"}
                </p>
                <p className="mt-1 text-xs">What went well, what didn&apos;t, and what to improve will appear here.</p>
              </div>
            ) : session.reflectionStatus === "failed" ? (
              <div role="alert" className="border-l-4 border-danger bg-panel p-4 text-sm">
                <p className="font-semibold uppercase tracking-wider text-danger">Reflection Failed</p>
                <p className="mt-1 text-danger">{session.reflectionError}</p>
                <form action={retryReflectionAction} className="mt-3">
                  <input type="hidden" name="projectId" value={projectId} />
                  <input type="hidden" name="sessionId" value={sessionId} />
                  <PendingSubmitButton pendingLabel="Queuing…" className="rf-button-secondary border-danger text-danger not-disabled:hover:bg-danger">
                    Retry Reflection
                  </PendingSubmitButton>
                </form>
              </div>
            ) : session.reflectionStatus === "skipped" ? (
              <p className="border border-neutral-900 bg-black p-4 text-sm text-muted">{session.reflectionError ?? "Reflection skipped."}</p>
            ) : (
              <>
                <pre className="whitespace-pre-wrap border border-neutral-900 bg-black p-4 text-sm text-muted">
                  {session.reflectionData ?? "No reflection data captured."}
                </pre>
                {canViewFullLog && session.reflectionData ? (
                  <Link href="/improvement-pipeline?filter=queued" className="text-sm font-medium text-accent">
                    View improvement tasks
                  </Link>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/** Where an accepted session's branch is on its way into the integration branch. The message is repository text. */
function IntegrationPanel({ session }: { session: Session }) {
  const state = session.integrationState!;
  const inProgress = state.status === "queued" || state.status === "merging";
  const tone = state.status === "merged" ? "border-success text-success" : state.status === "escalated" ? "border-danger text-danger" : "border-warning text-warning";
  return (
    <div className={`border-l-4 bg-panel p-4 text-sm ${tone}`} aria-live="polite">
      {inProgress ? <AutoRefresh /> : null}
      <p className="font-semibold uppercase tracking-wider">Integration: {INTEGRATION_STATUS_LABELS[state.status]}</p>
      <p className="mt-1 text-muted">
        Sent back to the agent {state.attempts} time{state.attempts === 1 ? "" : "s"}.
      </p>
      {state.message ? <p className="mt-1 whitespace-pre-wrap text-muted">{state.message}</p> : null}
      {canRetryIntegration(session) ? (
        <form action={retryIntegrationAction} className="mt-3">
          <input type="hidden" name="projectId" value={session.projectId} />
          <input type="hidden" name="sessionId" value={session.id} />
          <PendingSubmitButton pendingLabel="Queuing…" className="rf-button-secondary border-danger text-danger not-disabled:hover:bg-danger">
            Retry integration
          </PendingSubmitButton>
        </form>
      ) : null}
    </div>
  );
}

function BranchPushPanel({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const session = getSessionById(sessionId);
  const parent = getParentRepositoryByProjectId(projectId);
  const push = session?.branchPush;
  const repoUrl = parent ? `https://github.com/${parent.githubOrg}/${parent.githubRepoName}` : undefined;
  const tone = push?.status === "pushed" ? "border-success text-success" : push?.status === "failed" ? "border-danger text-danger" : "border-neutral-700 text-muted";
  return (
    <div className={`border-l-4 bg-panel p-4 text-sm ${tone}`}>
      <p className="font-semibold uppercase tracking-wider">GitHub Branch</p>
      <p className="mt-1">{push ? push.message : "Not pushed yet."}</p>
      {push?.status === "pushed" && push.branch && repoUrl && parent ? (
        <a
          href={`${repoUrl}/compare/${encodeURIComponent(parent.defaultBranch)}...${encodeURIComponent(push.branch)}`}
          target="_blank"
          rel="noreferrer"
          className="mt-2 inline-block text-accent"
        >
          Review changes on GitHub
        </a>
      ) : null}
      <p className="mt-2 text-xs text-muted">
        Completing a session pushes the branch the agent worked on. The default branch is never pushed or force-pushed.
      </p>
      <form action={pushSessionBranchAction} className="mt-3">
        <input type="hidden" name="projectId" value={projectId} />
        <input type="hidden" name="sessionId" value={sessionId} />
        <PendingSubmitButton pendingLabel="Pushing…" className="rf-button-secondary">
          {push ? "Push Again" : "Push Branch"}
        </PendingSubmitButton>
      </form>
    </div>
  );
}
