import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision, requestDecisionAgain } from "@/lib/autonomy/decisions";
import {
  allowSessionOverBudget,
  budgetQuestionKey,
  checkEscalation,
  checkSpend,
  clearSpendAllowance,
  estimateSessionCostUsd,
  failureCount,
  findOpenSpendQuestion,
  hasSpendAllowance,
  recordAllowanceUse,
  recordFailure,
  resumeSpendRefusedOn,
  withdrawResumeSpendQuestion
} from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { mayAttemptHostWork } from "@/lib/agent-host/backoff";
import { hasHostOwnedRuntimeForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { listAllProjects, listSessionsForProject } from "@/lib/mock-db";
import { buildHandBackMessage, handBackDetail, isHandedBack } from "@/lib/integration-state";
import type { HandBackInfo } from "@/lib/integration-state";
import { refreshHandBack } from "@/lib/integration-handback";
import { MODEL_REFUSED, roleModelHold } from "@/lib/role-models";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { sessionWorkingDirectory } from "@/lib/session-workspace";
import type { GateOutcome } from "@/lib/autonomy/policy";
import type { Session } from "@/lib/types";

const logger = getLogger("autonomy.recovery");

/** Sent into the resumed conversation. The execution prompt is never re-sent (it made agents redo finished work). */
export const RESTART_MESSAGE =
  "The Recursive Factory app restarted while you were working, so your process was interrupted. " +
  "Run `git status`, check the current branch and `git log`, then continue the approved plan from where it stopped. " +
  "Do not redo work that is already committed.";

/** Sent instead when the last turn never ran because Claude refused the model. */
const MODEL_CHANGED_MESSAGE =
  "Your last turn did not run, because the model that was set could not be used. Another one is set now. " +
  "Run `git status`, check the current branch and `git log`, then carry out the last instructions you were given. " +
  "Do not redo work that is already committed.";

/**
 * The restart message, plus the outstanding instruction when the session was sent back to update its branch: a generic
 * "continue the approved plan" made an agent report the plan as done and drop the conflict it had been handed.
 */
export function buildRestartMessage(session: Session, info: HandBackInfo | undefined = session.integrationState): string {
  const handedBack = session.integrationState?.status;
  if (session.agentTurn?.subtype === MODEL_REFUSED) {
    return isHandedBack(handedBack) ? `${MODEL_CHANGED_MESSAGE}\n\n${buildHandBackMessage(handedBack, handBackDetail(session), info)}` : MODEL_CHANGED_MESSAGE;
  }
  if (isHandedBack(handedBack)) {
    return `${RESTART_MESSAGE}\n\nThe approved plan itself is finished; what you were doing when the app restarted is this:\n\n${buildHandBackMessage(handedBack, handBackDetail(session), info)}`;
  }
  return RESTART_MESSAGE;
}

/** The restart message for this session, with the hand-back's instruction refreshed from the branch as it is now. */
function restartMessageFor(session: Session, gitMode?: GitRuntimeMode): string {
  const handedBack = session.integrationState?.status;
  const info = isHandedBack(handedBack)
      ? refreshHandBack(session, { kind: handedBack, cwd: sessionWorkingDirectory(session), mode: gitMode })
      : undefined;
  return buildRestartMessage(session, info);
}

/** Sessions whose restart is under way: the agent has no live runtime yet, but they are not to be restarted or asked about. */
// Shared across module copies, so the scheduler's recovery and a decision answer see the same restarts.
const globalRestarts = globalThis as typeof globalThis & { __rfRestartingSessions?: Set<string> };
const restarting = (globalRestarts.__rfRestartingSessions ??= new Set<string>());

export function isRestarting(sessionId: string): boolean {
  return restarting.has(sessionId);
}

/**
 * Restarts the agent of an interrupted session. `overBudget` uses up the session's allowance: it covers this one attempt,
 * and is given back only when the agent host was unreachable or too old, so nothing was attempted.
 */
export async function restartSession(
  session: Session,
  options: { overBudget: boolean; start?: typeof startAgentInBackground; gitMode?: GitRuntimeMode }
): ReturnType<typeof startAgentInBackground> {
  const message = restartMessageFor(session, options.gitMode);
  if (options.overBudget) {
    clearSpendAllowance(session.id);
  }
  let attempted = true;
  restarting.add(session.id);
  try {
    const started = await (options.start ?? startAgentInBackground)({ sessionId: session.id, message });
    attempted = started.ok || !(started.hostUnreachable || started.hostOutdated);
    return started;
  } finally {
    restarting.delete(session.id);
    if (options.overBudget) {
      if (attempted) {
        recordAllowanceUse(session.projectId, session.id, "restart the agent");
      } else {
        allowSessionOverBudget(session.id);
      }
    }
  }
}

/** A resume would go over the budget: asks, unless a question is open or "Not now" was the answer today. */
function askResumeSpend(session: Session, title: string, spend: GateOutcome, now: Date): RecoveryOutcome {
  const { id: sessionId, projectId } = session;
  if (findOpenSpendQuestion(projectId, (action) => action.type === "resume_session" && action.sessionId === sessionId)) {
    return "asked";
  }
  const day = now.toISOString().slice(0, 10);
  const { key, refused } = budgetQuestionKey(projectId, `spend:resume:${sessionId}:${day}`, "later");
  if (refused || resumeSpendRefusedOn(projectId, sessionId, day)) {
    return "skipped";
  }
  requestDecision({
    projectId,
    dedupeKey: key,
    title: `Over budget: resume ${title}`,
    question: "This work stopped when the app restarted, and picking it up again would go over your Claude budget. Do you want to allow it?",
    context: `${spend.reason}\n\nAllowing it restarts the agent once; your limits stay as they are. "Not now" leaves the work paused: the app asks again on a later day, or resumes it by itself once it fits the budget.`,
    options: [
      { id: "retry", label: "Allow it", description: "Restart the agent this once." },
      { id: "later", label: "Not now", description: "Leave the work paused." },
      { id: "stop", label: "Stop this work", description: "The session will show as Stopped. Nothing is published." }
    ],
    ruleId: spend.ruleId,
    link: `/projects/${projectId}/sessions/${sessionId}`,
    action: { type: "resume_session", sessionId }
  });
  return "asked";
}

/** A session that went quiet this recently may be a person opening it right now; leave it alone for a moment. */
const RESUME_GRACE_MS = Number(process.env.RF_AUTOPILOT_RESUME_GRACE_MS || "60000");

/**
 * Executing sessions whose agent was interrupted: no live process, and not sitting idle after a finished turn.
 * Conversations the agent host owns are never interrupted by an app restart, and one it paused for an update is
 * resumed by the update flow: neither is recovered here (that would resume the same conversation twice).
 */
export function findInterruptedSessions(now: Date = new Date()): Session[] {
  const interrupted: Session[] = [];
  for (const project of listAllProjects()) {
    for (const session of listSessionsForProject(project.id)) {
      if (session.status !== "executing" || hasLiveRuntimeForAppSession(session.id) || hasHostOwnedRuntimeForAppSession(session.id)) {
        continue;
      }
      // An idle agent whose process went away (idle timeout) finished its turn: that is finished work, not an interruption.
      if (session.agentTurn?.state === "idle" && session.agentTurn.subtype === "success") {
        continue;
      }
      if (now.getTime() - Date.parse(session.updatedAt) < RESUME_GRACE_MS) {
        continue;
      }
      interrupted.push(session);
    }
  }
  return interrupted;
}

export type RecoveryOutcome = "resumed" | "asked" | "skipped";

export interface RecoveryDeps {
  start?: typeof startAgentInBackground;
  now?: Date;
  gitMode?: GitRuntimeMode;
}

/**
 * Resumes the Claude conversation of every interrupted executing session in the background (no browser needed). Each
 * attempt counts against the escalation limit until the agent completes a turn; past it the session gets a decision
 * instead of another retry.
 */
export async function recoverInterruptedSessions(deps: RecoveryDeps = {}): Promise<Array<{ sessionId: string; outcome: RecoveryOutcome }>> {
  const results: Array<{ sessionId: string; outcome: RecoveryOutcome }> = [];
  // The agent host was unreachable a moment ago: wait out the backoff instead of trying (and counting failures) again.
  if (!mayAttemptHostWork(deps.now?.getTime())) {
    logger.info("recovery waits for the agent host (backoff)");
    return results;
  }
  /** Resumed in this pass, per project: their cost is not in the ledger yet. */
  const resumed = new Map<string, number>();
  for (const session of findInterruptedSessions(deps.now)) {
    // The list was made before this pass started restarting agents; an answer may have started this one meanwhile.
    if (isRestarting(session.id) || hasLiveRuntimeForAppSession(session.id) || hasHostOwnedRuntimeForAppSession(session.id)) {
      continue;
    }
    // Nothing is tried or counted while the builder's model is refused; the next pass after it is set again resumes.
    if (roleModelHold(session.projectId, "builder")) {
      results.push({ sessionId: session.id, outcome: "skipped" });
      continue;
    }
    const rules = loadPolicy(session.projectId).rules;
    const context = { projectId: session.projectId, sessionId: session.id };
    const link = `/projects/${session.projectId}/sessions/${session.id}`;
    const title = (session.initialPrompt.split("\n").find((line) => line.trim()) ?? session.id).slice(0, 80);

    const askForHelp = (reason: string) => {
      const attempts = failureCount("resume", session.id);
      // "Try again" clears the count, so the same number comes back when it fails as often again.
      requestDecisionAgain({
        projectId: session.projectId,
        dedupeKey: `resume:${session.id}:${attempts}`,
        title: `Work was interrupted: ${title}`,
        question: "This work stopped when the app restarted and the app could not pick it up again. What should it do?",
        context: `${reason}\n\nIt tried ${attempts} time${attempts === 1 ? "" : "s"} (your limit is ${rules.escalation.maxFailures}). Trying again resumes the agent where it stopped; after stopping, the session will show as Stopped and nothing is published.`,
        options: [
          { id: "retry", label: "Try again", description: "Resume the agent from where it stopped." },
          { id: "stop", label: "Stop this work", description: "The session will show as Stopped. Nothing is published." }
        ],
        ruleId: "escalation",
        link,
        action: { type: "resume_session", sessionId: session.id }
      }, { mayBeInProgress: true });
    };

    if (checkEscalation(rules, "resume", session.id).outcome === "ask") {
      askForHelp("The agent was resumed several times without finishing a turn.");
      results.push({ sessionId: session.id, outcome: "asked" });
      continue;
    }

    try {
      const now = deps.now ?? new Date();
      const before = resumed.get(session.projectId) ?? 0;
      const spend = checkSpend(rules, session.projectId, estimateSessionCostUsd(session.projectId, now) * (before + 1), now);
      const overBudget = spend.outcome === "ask";
      if (overBudget && !hasSpendAllowance(session.id)) {
        // The session stays executing and nothing counts as a failed resume.
        results.push({ sessionId: session.id, outcome: askResumeSpend(session, title, spend, now) });
        continue;
      }
      withdrawResumeSpendQuestion(session.projectId, session.id);
      const started = await restartSession(session, { overBudget, start: deps.start, gitMode: deps.gitMode });
      if (!started.ok && started.hostUnreachable) {
        // Not the session's fault and nothing is lost: the attempt does not count, and the rest wait for the host too.
        logger.warn("agent host unreachable, recovery postponed", { ...context, reason: started.reason });
        results.push({ sessionId: session.id, outcome: "skipped" });
        break;
      }
      if (!started.ok && started.hostOutdated) {
        // Waits for an update of the host. Other sessions may still start, so the pass goes on.
        logger.warn("agent host too old, resume postponed", { ...context, reason: started.reason });
        results.push({ sessionId: session.id, outcome: "skipped" });
        continue;
      }
      recordFailure("resume", session.id);
      if (started.ok) {
        resumed.set(session.projectId, before + 1);
        recordAutopilotEvent({
          projectId: session.projectId,
          ruleId: "escalation",
          kind: "automatic",
          summary: `Resumed interrupted session ${session.id}`,
          outcome: "The app restarted; the agent was asked to check git status and continue the approved plan.",
          refs: { sessionId: session.id }
        });
        results.push({ sessionId: session.id, outcome: "resumed" });
        continue;
      }
      logger.warn("could not resume a session", { ...context, reason: started.reason });
      if (checkEscalation(rules, "resume", session.id).outcome === "ask") {
        askForHelp(`Could not resume: ${started.reason}`);
        results.push({ sessionId: session.id, outcome: "asked" });
      } else {
        results.push({ sessionId: session.id, outcome: "skipped" });
      }
    } catch (error) {
      logger.error("resume threw", { ...context, error: serializeError(error) });
      results.push({ sessionId: session.id, outcome: "skipped" });
    }
  }
  return results;
}
