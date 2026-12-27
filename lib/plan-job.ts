/**
 * Manual plan proposals run in the plan lane of the background job queue, not inside the server action: the owners'
 * consults and the planner take minutes. The job is stored on the session (`planJob`) for the page and for restart
 * recovery. It is rechecked when it starts and again before it saves: the project and session, the requester's access,
 * the status, and that it is still the session's job.
 */
import { randomUUID } from "node:crypto";

import { enqueueBackgroundJob, processBootTimeIso } from "@/lib/claude/background-jobs";
import { generateSessionPlan, planFailureCode } from "@/lib/claude/session-plan";
import type { SessionPlanResult } from "@/lib/claude/session-plan";
import { classifyUsageLimit } from "@/lib/dispatch/usage-limit";
import { isUpdateQuiesced } from "@/lib/host-updater/quiesce";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  checkoutProjectRepositories,
  getProjectById,
  getSessionById,
  hasProjectAccess,
  listAllSessions,
  listRepositoriesForProject,
  listUsers,
  patchSession,
  setSessionPlan
} from "@/lib/mock-db";
import { preparePlanCheckout } from "@/lib/plan-checkout";
import type { PlanCheckout } from "@/lib/plan-checkout";
import { consultPlanOwners, describeUnavailableOwners } from "@/lib/playbooks/plan-owners";
import type { PlanConsult } from "@/lib/playbooks/plan-owners";
import { redactText } from "@/lib/playbooks/text";
import { roleModelHold } from "@/lib/role-models";
import { sharedCheckoutInUse } from "@/lib/session-workspace";
import type { PlanJob, Session } from "@/lib/types";

const logger = getLogger("plan-job");

/** No owner consult starts later than this after the job started; one already running has its own run timeout. */
export const PLAN_CONSULT_LIMIT_MS = 10 * 60_000;
/** The priority dispatched plans have in the plan lane (`runInPlanLane`). */
const PLAN_PRIORITY = 100;

export const INTERRUPTED_PLAN_JOB = "Planning was interrupted by a restart, propose again.";
export const UPDATE_WAITING_PLAN_JOB = "The server is about to be updated, so no plan starts now. Propose again in a few minutes.";

export function isPlanJobActive(session: Pick<Session, "planJob">): boolean {
  return session.planJob?.state === "queued" || session.planJob?.state === "running";
}

const planningStatus = (session: Session) => session.status === "refining";

/**
 * Queues a plan for a session the caller has already checked (access, project, status). A second request while one is
 * queued or running does nothing.
 */
export function queuePlanJob(input: { sessionId: string; requesterId: string; refinement: string; requestId: string }): "queued" | "duplicate" | "update_waiting" {
  const session = getSessionById(input.sessionId);
  if (!session || isPlanJobActive(session)) return "duplicate";
  const now = new Date().toISOString();
  const job: PlanJob = { id: randomUUID(), state: "queued", requesterId: input.requesterId, refinement: input.refinement, queuedAt: now, updatedAt: now };
  // No planning starts while the host updater waits to replace the app: the switch would cut it off. The page says so.
  if (isUpdateQuiesced()) {
    patchSession(session.id, { planJob: { ...job, state: "failed", error: UPDATE_WAITING_PLAN_JOB } });
    return "update_waiting";
  }
  patchSession(session.id, { planJob: job });
  const queued = enqueueBackgroundJob(`plan-session:${session.id}`, () => runPlanJob(session.id, job.id, input.requestId), {
    projectId: session.projectId,
    lane: "plan",
    priority: PLAN_PRIORITY
  });
  if (!queued) fail(session.id, job.id, "An earlier plan job for this session has not finished. Propose again.");
  logger.info("plan job queued", { requestId: input.requestId, userId: input.requesterId, projectId: session.projectId, sessionId: session.id });
  return "queued";
}

/** The session, only while `jobId` is still its job. */
function ownSession(sessionId: string, jobId: string): Session | undefined {
  const session = getSessionById(sessionId);
  return session?.planJob?.id === jobId ? session : undefined;
}

function fail(sessionId: string, jobId: string, error: string, why: Pick<PlanJob, "authUnavailable" | "stoppedAtCap"> = {}): void {
  const session = ownSession(sessionId, jobId);
  if (!session) return;
  patchSession(sessionId, {
    planJob: { ...session.planJob!, state: "failed", error: redactText(error), ...why, updatedAt: new Date().toISOString() }
  });
}

/**
 * The session if the job may still go on. Otherwise the job ends here: dropped when the session left planning or the
 * project is gone, failed with the reason when the requester lost access.
 */
function stillWanted(sessionId: string, jobId: string): Session | undefined {
  const session = ownSession(sessionId, jobId);
  if (!session) return undefined;
  const requesterId = session.planJob!.requesterId;
  if (!getProjectById(session.projectId) || !planningStatus(session)) {
    patchSession(sessionId, { planJob: undefined });
    logger.info("plan job dropped", { projectId: session.projectId, sessionId, status: session.status });
    return undefined;
  }
  if (!listUsers().find((user) => user.id === requesterId)?.active || !hasProjectAccess(requesterId, session.projectId)) {
    fail(sessionId, jobId, "The person who asked for this plan no longer has access to the project.");
    logger.info("plan job refused", { userId: requesterId, projectId: session.projectId, sessionId });
    return undefined;
  }
  return session;
}

async function runPlanJob(sessionId: string, jobId: string, requestId: string): Promise<void> {
  // The queue calls this from inside the request that asked; let that request answer first.
  await new Promise((resolve) => setImmediate(resolve));
  const session = stillWanted(sessionId, jobId);
  if (!session) return;
  const job = session.planJob!;
  const { projectId } = session;
  const userId = job.requesterId;
  const context = { requestId, userId, projectId, sessionId };
  const startedAt = new Date();
  patchSession(sessionId, { planJob: { ...job, state: "running", startedAt: startedAt.toISOString(), updatedAt: startedAt.toISOString() } });

  let checkout: PlanCheckout | undefined;
  try {
    // Plan (and then execute) against the latest default branch, not whatever branch the previous session
    // left checked out. The refresh only updates the shared checkout (never a session worktree), keeps local work (stash / rf/rescued-*) and is skipped while a legacy session works in the shared checkout.
    const liveAgent = sharedCheckoutInUse(projectId);
    const refreshed = checkoutProjectRepositories({ projectId, userId, skipRemoteRefresh: liveAgent });
    logger.info("plan job started", { ...context, checkoutRefreshed: Boolean(refreshed) && !liveAgent });

    const repositories = listRepositoriesForProject(projectId);
    const linkedRepositoryNames = (session.context?.linkedRepositoryIds ?? [])
      .map((id) => repositories.find((repository) => repository.id === id)?.name)
      .filter((name): name is string => Boolean(name));
    const linkedSessionPrompts = (session.context?.linkedSessionIds ?? [])
      .map((id) => getSessionById(id))
      .filter((linked): linked is Session => Boolean(linked) && linked?.projectId === projectId)
      .map((linked) => ({ id: linked.id, prompt: linked.initialPrompt }));

    const held = roleModelHold(projectId, "planner");
    if (held) {
      // Said before the owners are asked, which costs money.
      fail(sessionId, jobId, held);
      return;
    }
    let owners: PlanConsult | undefined;
    // The plan reads the code the session will start from, not whatever the shared checkout has checked out.
    checkout = preparePlanCheckout({ projectId, userId, brief: session.initialPrompt, baseBranch: session.baseBranch, briefChoosesBranches: !session.dispatchedTaskIds?.length });
    let result: SessionPlanResult;
    if (!checkout.ok) {
      result = { ok: false, reason: checkout.reason, authUnavailable: false };
    } else {
      const deadline = startedAt.getTime() + PLAN_CONSULT_LIMIT_MS;
      owners = await consultPlanOwners({ projectId, brief: session.initialPrompt, asker: "planner", sessionId, deadline }, { repoRoot: checkout.cwd });
      result = await generateSessionPlan({
        checkout,
        ownerAdvice: owners.advice,
        projectId,
        projectName: getProjectById(projectId)!.name,
        prompt: session.initialPrompt,
        refinement: job.refinement,
        agentId: session.agentId,
        context: session.context,
        linkedRepositoryNames,
        linkedSessionPrompts,
        rejectedPlan: session.plan || undefined,
        priorWork: session.priorWork,
        requestId,
        sessionId
      });
    }

    // Nothing is awaited between this check and the write.
    if (!stillWanted(sessionId, jobId)) return;
    if (!result.ok) {
      logger.info("plan job failed", { ...context, failure: planFailureCode(result, Boolean(classifyUsageLimit(result.reason)), checkout && !checkout.ok) });
      fail(sessionId, jobId, result.reason, { ...(result.authUnavailable ? { authUnavailable: true } : {}), ...(result.stoppedAtCap ? { stoppedAtCap: true } : {}) });
      return;
    }
    // A person approves this plan, so an owner that could not be consulted is named in it.
    const planText = owners?.unavailable.length ? `${result.planText}\n\nNote: ${describeUnavailableOwners(owners.unavailable)}` : result.planText;
    setSessionPlan(sessionId, planText, { summary: result.summary, refinement: job.refinement, planCommit: result.planCommit, planModel: result.planModel });
    logger.info("plan job saved a plan", { ...context, planSteps: result.plan.steps.length });
  } catch (error) {
    logger.error("plan generation threw", { ...context, error: serializeError(error) });
    fail(sessionId, jobId, "Plan generation failed unexpectedly.");
  } finally {
    if (checkout?.ok) checkout.release();
  }
}

/**
 * Jobs live in this process only: after a restart, those queued or running before it are marked failed. They are not run
 * again, so a restart never spends on its own.
 */
export function failInterruptedPlanJobs(bootTimeIso: string = processBootTimeIso()): number {
  let failed = 0;
  for (const session of listAllSessions()) {
    if (!isPlanJobActive(session) || session.planJob!.queuedAt >= bootTimeIso) continue;
    fail(session.id, session.planJob!.id, INTERRUPTED_PLAN_JOB);
    failed += 1;
  }
  return failed;
}
