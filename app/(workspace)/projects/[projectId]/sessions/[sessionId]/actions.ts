"use server";

import { notFound, redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { requireSessionUser } from "@/lib/auth";
import { releaseRejectedSession } from "@/lib/autonomy/dispatcher";
import { runLoggedAction } from "@/lib/actions/run-action";
import { sharedCheckoutInUse } from "@/lib/session-workspace";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import { scheduleSessionReflection } from "@/lib/claude/session-reflection";
import type { SessionPlanResult } from "@/lib/claude/session-plan";
import { canRetryIntegration, enqueueIntegration } from "@/lib/integration";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { preparePlanCheckout } from "@/lib/plan-checkout";
import { consultPlanOwners, describeUnavailableOwners } from "@/lib/playbooks/plan-owners";
import type { PlanConsult } from "@/lib/playbooks/plan-owners";
import type { PlanCheckout } from "@/lib/plan-checkout";
import { raiseSessionHeldFiles } from "@/lib/held-files-decision";
import {
  checkoutProjectRepositories,
  getAgentById,
  getProjectById,
  getSessionById,
  listRepositoriesForProject,
  pushSessionWork,
  setSessionPlan,
  updateSessionReflectionStatus
} from "@/lib/mock-db";
import { transitionSession } from "@/lib/session-lifecycle";
import type { Session } from "@/lib/types";
import { emitWorkflowSignal } from "@/lib/workflows/signals";

const logger = getLogger("action.session-runner");

type SettableStatus = Exclude<Session["status"], "pending_input">;

/**
 * Status changes the runner UI offers. "approved" is only reachable through plan generation,
 * so plan approval cannot be skipped by posting a status directly.
 */
const ALLOWED_TRANSITIONS: Record<Session["status"], readonly SettableStatus[]> = {
  pending_input: [],
  refining: [],
  approved: ["executing", "refining"],
  executing: ["completed", "failed"],
  completed: ["executing", "failed"],
  failed: ["executing", "completed"]
};

function sessionPath(projectId: string, sessionId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export async function proposePlanAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const refinement = String(formData.get("refinement") || "").trim();
  const basePath = sessionPath(projectId, sessionId);

  await runLoggedAction(
    logger,
    { route: "/projects/[projectId]/sessions/[sessionId]#proposePlan", projectId, sessionId },
    async (requestLog, setMeta) => {
      const user = await requireProjectAccess(projectId);
      setMeta({ userId: user.id });
      const project = getProjectById(projectId);
      const session = getSessionById(sessionId);
      if (!project || !session || session.projectId !== projectId) {
        notFound();
      }
      if (session.status !== "refining" && session.status !== "pending_input") {
        setMeta({ rejected: "invalid_status", sessionStatus: session.status });
        redirect(basePath);
      }

      // Plan (and then execute) against the latest default branch, not whatever branch the previous session
      // left checked out. The refresh only updates the shared checkout (never a session worktree), keeps local work (stash / rf/rescued-*) and is skipped while a legacy session works in the shared checkout.
      const liveAgent = sharedCheckoutInUse(projectId);
      const refreshed = checkoutProjectRepositories({ projectId, userId: user.id, skipRemoteRefresh: liveAgent });
      setMeta({ checkoutRefreshed: Boolean(refreshed) && !liveAgent });

      const repositories = listRepositoriesForProject(projectId);
      const linkedRepositoryNames = (session.context?.linkedRepositoryIds ?? [])
        .map((id) => repositories.find((repository) => repository.id === id)?.name)
        .filter((name): name is string => Boolean(name));
      const linkedSessionPrompts = (session.context?.linkedSessionIds ?? [])
        .map((id) => getSessionById(id))
        .filter((linked): linked is Session => Boolean(linked) && linked?.projectId === projectId)
        .map((linked) => ({ id: linked.id, prompt: linked.initialPrompt }));

      let checkout: PlanCheckout | undefined;
      let result: SessionPlanResult;
      let owners: PlanConsult | undefined;
      try {
        // The plan reads the code the session will start from, not whatever the shared checkout has checked out.
        checkout = preparePlanCheckout({ projectId, userId: user.id, brief: session.initialPrompt, baseBranch: session.baseBranch, briefChoosesBranches: !session.dispatchedTaskIds?.length });
        if (checkout.ok) {
          owners = await consultPlanOwners({ projectId, brief: session.initialPrompt, asker: "planner", sessionId }, { repoRoot: checkout.cwd });
        }
        result = !checkout.ok ? { ok: false, reason: checkout.reason, authUnavailable: false } : await generateSessionPlan({
          checkout,
          ownerAdvice: owners?.advice,
          projectId,
          projectName: project.name,
          prompt: session.initialPrompt,
          refinement,
          agent: getAgentById(session.agentId),
          context: session.context,
          linkedRepositoryNames,
          linkedSessionPrompts,
          rejectedPlan: session.plan || undefined,
          priorWork: session.priorWork,
          requestId: requestLog.requestId,
          sessionId
        });
      } catch (error) {
        logger.error("plan generation threw", { requestId: requestLog.requestId, projectId, sessionId, error: serializeError(error) });
        result = { ok: false, reason: "Plan generation failed unexpectedly.", authUnavailable: false };
      } finally {
        if (checkout?.ok) checkout.release();
      }

      if (!result.ok) {
        setMeta({ planError: result.reason, authUnavailable: result.authUnavailable });
        const params = new URLSearchParams({ planError: result.reason, draft: refinement });
        if (result.authUnavailable) {
          params.set("planAuth", "1");
        }
        redirect(`${basePath}?${params.toString()}`);
      }

      // A person approves this plan, so an owner that could not be consulted is named in it.
      const planText = owners?.unavailable.length ? `${result.planText}\n\nNote: ${describeUnavailableOwners(owners.unavailable)}` : result.planText;
      setSessionPlan(sessionId, planText, { summary: result.summary, refinement, planCommit: result.planCommit });
      setMeta({ planSteps: result.plan.steps.length });
      redirect(basePath);
    }
  );
}

export async function setStatusAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const status = String(formData.get("status") || "");
  const errorSummary = String(formData.get("errorSummary") || "").trim();
  const basePath = sessionPath(projectId, sessionId);

  await runLoggedAction(
    logger,
    { route: "/projects/[projectId]/sessions/[sessionId]#setStatus", projectId, sessionId },
    async (_log, setMeta) => {
      const user = await requireProjectAccess(projectId);
      setMeta({ userId: user.id, requestedStatus: status });
      const session = getSessionById(sessionId);
      if (!session || session.projectId !== projectId) {
        notFound();
      }

      const allowed = ALLOWED_TRANSITIONS[session.status];
      if (!allowed.includes(status as SettableStatus)) {
        setMeta({ rejected: "invalid_transition", sessionStatus: session.status });
        redirect(basePath);
      }

      // "Reject" on a plan the autopilot dispatched closes the session, so it stops holding its part of the code.
      // Checked above: the user is a member of projectId and the session belongs to it. The release only acts on
      // sessions the dispatcher started (false for every other, which takes the ordinary path below).
      if (status === "refining" && releaseRejectedSession(sessionId, user.id)) {
        setMeta({ releasedRejectedPlan: true });
        redirect(basePath);
      }
      transitionSession(sessionId, status as SettableStatus, { errorSummary, actorUserId: user.id });
      redirect(basePath);
    }
  );
}

export async function retryReflectionAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const basePath = sessionPath(projectId, sessionId);

  await runLoggedAction(
    logger,
    { route: "/projects/[projectId]/sessions/[sessionId]#retryReflection", projectId, sessionId },
    async (_log, setMeta) => {
      const user = await requireProjectAccess(projectId);
      setMeta({ userId: user.id });
      const session = getSessionById(sessionId);
      if (!session || session.projectId !== projectId) {
        notFound();
      }
      const ended = session.status === "completed" || session.status === "failed";
      if (!ended || session.reflectionStatus !== "failed") {
        setMeta({ rejected: "not_retryable", sessionStatus: session.status, reflectionStatus: session.reflectionStatus });
        redirect(basePath);
      }

      updateSessionReflectionStatus(sessionId, "pending", undefined, { requestedByPerson: true });
      scheduleSessionReflection(sessionId);
      redirect(basePath);
    }
  );
}

export async function pushSessionBranchAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const basePath = sessionPath(projectId, sessionId);

  await runLoggedAction(
    logger,
    { route: "/projects/[projectId]/sessions/[sessionId]#pushBranch", projectId, sessionId },
    async (_log, setMeta) => {
      const user = await requireProjectAccess(projectId);
      setMeta({ userId: user.id });
      const session = getSessionById(sessionId);
      if (!session || session.projectId !== projectId) {
        notFound();
      }
      if (session.status !== "completed") {
        setMeta({ rejected: "not_completed", sessionStatus: session.status });
        redirect(basePath);
      }
      const outcome = pushSessionWork(sessionId, user.id);
      raiseSessionHeldFiles(sessionId, outcome);
      setMeta({ pushStatus: outcome?.status });
      redirect(basePath);
    }
  );
}

export async function retryIntegrationAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const sessionId = String(formData.get("sessionId") || "");
  const basePath = sessionPath(projectId, sessionId);

  await runLoggedAction(
    logger,
    { route: "/projects/[projectId]/sessions/[sessionId]#retryIntegration", projectId, sessionId },
    async (_log, setMeta) => {
      await requireSessionUser();
      const user = await requireProjectAccess(projectId);
      setMeta({ userId: user.id });
      const session = getSessionById(sessionId);
      if (!session || session.projectId !== projectId) {
        notFound();
      }
      // Nothing is awaited between this check and the write, so a second submit finds the session already queued.
      if (!canRetryIntegration(session) || !enqueueIntegration(sessionId, { resetAttempts: true })) {
        setMeta({ rejected: "not_retryable", sessionStatus: session.status, integrationStatus: session.integrationState?.status });
        redirect(basePath);
      }
      emitWorkflowSignal({ kind: "session_changed", projectId, sessionId });
      setMeta({ integrationRetry: "queued" });
      redirect(basePath);
    }
  );
}
