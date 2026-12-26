import { carryRequestOfTurn } from "@/lib/autonomy/carried-escalations";
import { clearFailures, clearSpendAllowance, withdrawResumeSpendQuestion } from "@/lib/autonomy/guards";
import { classifyAgentMessage } from "@/lib/autonomy/finished-work";
import { personRequest } from "@/lib/autonomy/policy";
import { getLogger } from "@/lib/logging/logger";
import { getSessionById, recordAgentTurn } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";

const logger = getLogger("autonomy.turns");
export const MAX_TEXT = 4000;
const MAX_REPLY_TEXT = 2000;
const EVALUATION_DELAY_MS = Number(process.env.RF_AUTOPILOT_EVAL_DELAY_MS || "5000");

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

/**
 * What is kept of the agent's last message: its end, redacted before it is cut, as `replyText` is. One that asks for a
 * person, or says that the agent is stuck, is kept whole: a person must be shown all of it before an answer settles it.
 */
function keepEnd(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  const whole = redactText(text);
  // Decided on the text as written: the redaction can take the very words that ask.
  if (personRequest(text)) return personRequest(whole) ? whole : `${whole}\n\nThe agent says that it needs a human decision; the words were redacted.`;
  return classifyAgentMessage(text) === "blocker" ? whole : whole.slice(-MAX_TEXT);
}

/** The agent started (or resumed) working: the session is not finished. Cheap: writes only on a change of state. */
export function noteAgentWorking(sessionId: string): void {
  const session = getSessionById(sessionId);
  if (!session || session.agentTurn?.state === "working") {
    return;
  }
  carryRequestOfTurn(sessionId);
  recordAgentTurn(sessionId, { state: "working" });
}

/** The agent's Claude turn ended (a `result` event) and the process is waiting for input. */
export function noteAgentTurnEnded(sessionId: string, result: { subtype: string; text?: string }): void {
  const session = getSessionById(sessionId);
  if (!session) {
    return;
  }
  recordAgentTurn(sessionId, {
    state: "idle",
    endedAt: new Date().toISOString(),
    subtype: result.subtype,
    lastText: result.text && keepEnd(result.text),
    ...(session.status === "executing" && result.subtype === "success" ? { finished: true as const } : {}),
    // Redacted from the whole message: a cut through a secret leaves a fragment the patterns no longer recognise.
    ...(result.text ? { replyText: redactText(result.text.trim()).slice(-MAX_REPLY_TEXT) } : {})
  });
  if (session.status === "executing" && result.subtype === "success") {
    // A completed turn means the resumed agent is working again: earlier resume attempts no longer count.
    clearFailures("resume", sessionId);
    clearSpendAllowance(sessionId);
    withdrawResumeSpendQuestion(session.projectId, sessionId);
    scheduleFinishedWorkCheck(sessionId);
  }
}

const pending = new Map<string, NodeJS.Timeout>();

/** Looks at a session shortly after its agent went idle, so a quick follow-up message does not trigger a check. */
export function scheduleFinishedWorkCheck(sessionId: string): void {
  if (isTestRuntime() || pending.has(sessionId)) {
    return;
  }
  const timer = setTimeout(() => {
    pending.delete(sessionId);
    void import("@/lib/autonomy/finished-work")
      .then(({ evaluateFinishedSession }) => evaluateFinishedSession(sessionId))
      .catch((error) => logger.error("finished-work check failed", { sessionId, error: error instanceof Error ? error.message : "unknown" }));
  }, EVALUATION_DELAY_MS);
  timer.unref();
  pending.set(sessionId, timer);
}
