import { carryRequestOfTurn } from "@/lib/autonomy/carried-escalations";
import { clearFailures, clearSpendAllowance, withdrawResumeSpendQuestion } from "@/lib/autonomy/guards";
import { detectHardStops } from "@/lib/autonomy/policy";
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
 * What is kept of the agent's last message: its end, and before it any line of the part cut off that asks for a person.
 * The first line says that something was cut, so such a request is read as part of a report, as it was written.
 */
function keepEnd(text: string): string {
  const end = text.slice(-MAX_TEXT);
  const asks = (part: string) => detectHardStops(part).includes("agent_requested");
  if (text.length <= MAX_TEXT || asks(end) || !asks(text)) return end;
  // Redacted before it is cut, as `replyText` is.
  const request = redactText(text).split("\n").map((line) => line.slice(0, 1000)).find(asks) ?? "The agent says that it needs a human decision; the words are in its full message.";
  return `[The start of this message was cut.]\n\n${request}\n\n${end}`;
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
