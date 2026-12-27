"use server";

import { notFound, redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { requireSessionUser } from "@/lib/auth";
import { releaseRejectedSession } from "@/lib/autonomy/dispatcher";
import { checkThenPush } from "@/lib/autonomy/publish-check";
import { runLoggedAction } from "@/lib/actions/run-action";
import { scheduleSessionReflection } from "@/lib/claude/session-reflection";
import { canRetryIntegration, enqueueIntegration } from "@/lib/integration";
import { getLogger } from "@/lib/logging/logger";
import { queuePlanJob } from "@/lib/plan-job";
import {
  getProjectById,
  getSessionById,
  recordSessionEnd,
  updateSessionReflectionStatus
} from "@/lib/mock-db";
import { transitionSession } from "@/lib/session-lifecycle";
import type { Session } from "@/lib/types";
import { emitWorkflowSignal } from "@/lib/workflows/signals";

const logger = getLogger("action.session-runner");

/**
 * Status changes the runner UI offers. "approved" is only reachable through plan generation,
 * so plan approval cannot be skipped by posting a status directly.
 */
const ALLOWED_TRANSITIONS: Record<Session["status"], readonly Session["status"][]> = {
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
      if (session.status !== "refining") {
        setMeta({ rejected: "invalid_status", sessionStatus: session.status });
        redirect(basePath);
      }

      // The owners' consults and the planner take minutes: they run in the plan lane (lib/plan-job.ts).
      setMeta({ planJob: queuePlanJob({ sessionId, requesterId: user.id, refinement, requestId: requestLog.requestId }) });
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

      // A plan the app closed is never retried, completed or failed again from this page.
      if (session.closedReason) {
        setMeta({ rejected: "closed_plan", closedReason: session.closedReason });
        redirect(basePath);
      }

      const allowed = ALLOWED_TRANSITIONS[session.status];
      if (!allowed.includes(status as Session["status"])) {
        setMeta({ rejected: "invalid_transition", sessionStatus: session.status });
        redirect(basePath);
      }

      // "Reject" on a plan the autopilot dispatched closes the session, so it stops holding its part of the code.
      // Checked above: the user is a member of projectId and the session belongs to it. The release only acts on
      // sessions the dispatcher started (false for every other, which takes the ordinary path below).
      if (status === "refining" && releaseRejectedSession(sessionId, user.id)) {
        recordSessionEnd(sessionId, "rejected");
        setMeta({ releasedRejectedPlan: true });
        redirect(basePath);
      }
      transitionSession(sessionId, status as Session["status"], { errorSummary, actorUserId: user.id });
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
      const ended = !session.closedReason && (session.status === "completed" || session.status === "failed");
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
      // The app checks the version it would push first, and asks a person where something needs their yes: anew, also
      // where a person kept an earlier answer's work unpublished.
      const outcome = await checkThenPush(sessionId, user.id, { again: true });
      setMeta({ pushStatus: outcome?.status, pushReason: outcome?.reason });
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
