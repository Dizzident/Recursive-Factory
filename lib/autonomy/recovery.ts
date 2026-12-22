import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision } from "@/lib/autonomy/decisions";
import { checkEscalation, failureCount, recordFailure } from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { mayAttemptHostWork } from "@/lib/agent-host/backoff";
import { hasHostOwnedRuntimeForAppSession, hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { listAllProjects, listSessionsForProject } from "@/lib/mock-db";
import { buildHandBackMessage } from "@/lib/integration-state";
import type { HandBackInfo } from "@/lib/integration-state";
import { refreshHandBack } from "@/lib/integration-handback";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { sessionWorkingDirectory } from "@/lib/session-workspace";
import type { Session } from "@/lib/types";

const logger = getLogger("autonomy.recovery");

/** Sent into the resumed conversation. The execution prompt is never re-sent (it made agents redo finished work). */
export const RESTART_MESSAGE =
  "The Recursive Factory app restarted while you were working, so your process was interrupted. " +
  "Run `git status`, check the current branch and `git log`, then continue the approved plan from where it stopped. " +
  "Do not redo work that is already committed.";

/**
 * The restart message, plus the outstanding instruction when the session was sent back to update its branch: a generic
 * "continue the approved plan" made an agent report the plan as done and drop the conflict it had been handed.
 */
export function buildRestartMessage(session: Session, info: HandBackInfo | undefined = session.integrationState): string {
  const handedBack = session.integrationState?.status;
  if (handedBack === "conflict" || handedBack === "checks_failed") {
    return `${RESTART_MESSAGE}\n\nThe approved plan itself is finished; what you were doing when the app restarted is this:\n\n${buildHandBackMessage(handedBack, session.integrationState?.message ?? "", info)}`;
  }
  return RESTART_MESSAGE;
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
  const start = deps.start ?? startAgentInBackground;
  const results: Array<{ sessionId: string; outcome: RecoveryOutcome }> = [];
  // The agent host was unreachable a moment ago: wait out the backoff instead of trying (and counting failures) again.
  if (!mayAttemptHostWork(deps.now?.getTime())) {
    logger.info("recovery waits for the agent host (backoff)");
    return results;
  }
  for (const session of findInterruptedSessions(deps.now)) {
    const rules = loadPolicy(session.projectId).rules;
    const context = { projectId: session.projectId, sessionId: session.id };
    const link = `/projects/${session.projectId}/sessions/${session.id}`;
    const title = (session.initialPrompt.split("\n").find((line) => line.trim()) ?? session.id).slice(0, 80);

    const askForHelp = (reason: string) => {
      const attempts = failureCount("resume", session.id);
      requestDecision({
        projectId: session.projectId,
        dedupeKey: `resume:${session.id}:${attempts}`,
        title: `Work was interrupted: ${title}`,
        question: "This work stopped when the app restarted and the app could not pick it up again. What should it do?",
        context: `${reason}\n\nIt tried ${attempts} time${attempts === 1 ? "" : "s"} (your limit is ${rules.escalation.maxFailures}). Trying again resumes the agent where it stopped; stopping marks the session failed and publishes nothing.`,
        options: [
          { id: "retry", label: "Try again", description: "Resume the agent from where it stopped." },
          { id: "stop", label: "Stop this work", description: "Mark the session as failed." }
        ],
        ruleId: "escalation",
        link,
        action: { type: "resume_session", sessionId: session.id }
      });
    };

    if (checkEscalation(rules, "resume", session.id).outcome === "ask") {
      askForHelp("The agent was resumed several times without finishing a turn.");
      results.push({ sessionId: session.id, outcome: "asked" });
      continue;
    }

    try {
      const handedBack = session.integrationState?.status;
      const info =
        handedBack === "conflict" || handedBack === "checks_failed"
          ? refreshHandBack(session, { kind: handedBack, cwd: sessionWorkingDirectory(session), mode: deps.gitMode })
          : undefined;
      const started = await start({ sessionId: session.id, message: buildRestartMessage(session, info) });
      if (!started.ok && started.hostUnreachable) {
        // Not the session's fault and nothing is lost: the attempt does not count, and the rest wait for the host too.
        logger.warn("agent host unreachable, recovery postponed", { ...context, reason: started.reason });
        results.push({ sessionId: session.id, outcome: "skipped" });
        break;
      }
      recordFailure("resume", session.id);
      if (started.ok) {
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
