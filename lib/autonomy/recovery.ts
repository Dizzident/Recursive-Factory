import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision } from "@/lib/autonomy/decisions";
import { checkEscalation, failureCount, recordFailure } from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { listAllProjects, listSessionsForProject } from "@/lib/mock-db";
import type { Session } from "@/lib/types";

const logger = getLogger("autonomy.recovery");

/** Sent into the resumed conversation. The execution prompt is never re-sent (it made agents redo finished work). */
export const RESTART_MESSAGE =
  "The Recursive Factory app restarted while you were working, so your process was interrupted. " +
  "Run `git status`, check the current branch and `git log`, then continue the approved plan from where it stopped. " +
  "Do not redo work that is already committed.";

/** A session that went quiet this recently may be a person opening it right now; leave it alone for a moment. */
const RESUME_GRACE_MS = Number(process.env.RF_AUTOPILOT_RESUME_GRACE_MS || "60000");

/** Executing sessions whose agent was interrupted: no live process, and not sitting idle after a finished turn. */
export function findInterruptedSessions(now: Date = new Date()): Session[] {
  const interrupted: Session[] = [];
  for (const project of listAllProjects()) {
    for (const session of listSessionsForProject(project.id)) {
      if (session.status !== "executing" || hasLiveRuntimeForAppSession(session.id)) {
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
}

/**
 * Resumes the Claude conversation of every interrupted executing session in the background (no browser needed). Each
 * attempt counts against the escalation limit until the agent completes a turn; past it the session gets a decision
 * instead of another retry.
 */
export async function recoverInterruptedSessions(deps: RecoveryDeps = {}): Promise<Array<{ sessionId: string; outcome: RecoveryOutcome }>> {
  const start = deps.start ?? startAgentInBackground;
  const results: Array<{ sessionId: string; outcome: RecoveryOutcome }> = [];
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

    recordFailure("resume", session.id);
    try {
      const started = await start({ sessionId: session.id, message: RESTART_MESSAGE });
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
