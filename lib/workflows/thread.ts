/**
 * One shared, ordered record per run: what each step found, hand-backs and the owner's notes. It is data, not a
 * conversation: every step is its own run and reads the messages written before it started.
 */
import { randomBytes } from "node:crypto";

import { oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";
import { isAppPath } from "@/lib/workflows/links";
import { listWorkflowMessages, putWorkflowRecord } from "@/lib/workflows/records";
import type { ThreadMessage, WorkflowRun } from "@/lib/workflows/types";

export const MAX_SUMMARY_CHARS = 3000;
export const MAX_CONTEXT_CHARS = 8000;
/** Above an owner's own per-reason limit, so a reason with the owner's name in front is not cut a second time. */
export const MAX_THREAD_REASON_CHARS = 2200;

export function listThread(runId: string): ThreadMessage[] {
  return listWorkflowMessages(runId);
}

const MAX_THREAD_REASONS = 30;

/** Redacted, each cut visibly, and those past the limit counted. */
function capReasons(reasons: readonly string[]): string[] {
  const kept = reasons.slice(0, MAX_THREAD_REASONS).map((reason) => truncateAtSentence(redactText(reason), MAX_THREAD_REASON_CHARS));
  const omitted = reasons.length - kept.length;
  return omitted > 0 ? [...kept, `…[${omitted} more reasons omitted]`] : kept;
}

export function postMessage(
  run: Pick<WorkflowRun, "id" | "projectId">,
  input: Omit<ThreadMessage, "id" | "runId" | "projectId" | "seq" | "createdAt">
): ThreadMessage {
  const thread = listThread(run.id);
  const seq = (thread[thread.length - 1]?.seq ?? 0) + 1;
  return putWorkflowRecord<ThreadMessage>("workflow_message", {
    ...input,
    id: `wm-${run.id}-${seq}-${randomBytes(2).toString("hex")}`,
    runId: run.id,
    projectId: run.projectId,
    seq,
    role: oneLine(input.role, 80),
    summary: truncateAtSentence(redactText(input.summary), MAX_SUMMARY_CHARS),
    reasons: input.reasons && capReasons(input.reasons),
    evidence: input.evidence?.filter((entry) => isAppPath(entry.href) && redactText(entry.href) === entry.href).slice(0, 10).map((entry) => ({ label: oneLine(entry.label, 120), href: entry.href })),
    createdAt: new Date().toISOString()
  });
}

function render(message: ThreadMessage): string {
  const verdict = message.verdict ? ` [${message.verdict}]` : "";
  const reasons = message.reasons?.length ? `\n${message.reasons.map((reason) => `  - ${reason}`).join("\n")}` : "";
  return `${message.seq}. ${message.role}${verdict}: ${message.summary}${reasons}`;
}

/**
 * What a step reads: the messages before `beforeSeq`, newest kept first when space runs out, hand-back reasons always
 * kept. Redacted again on the way out. `without` leaves out what those steps themselves said. `maxMessageChars` shortens a
 * longer message, so that one long message does not push out itself and all before it.
 */
export function threadContext(runId: string, beforeSeq = Number.MAX_SAFE_INTEGER, maxChars = MAX_CONTEXT_CHARS, without: readonly string[] = [], maxMessageChars = Number.POSITIVE_INFINITY): string {
  const messages = listThread(runId).filter((message) => message.seq < beforeSeq && !(message.kind === "step" && without.includes(message.stepId ?? "")));
  const kept = new Map<number, string>();
  let used = 0;
  const add = (message: ThreadMessage) => {
    if (kept.has(message.seq)) return true;
    const full = render(message);
    const text = full.length > maxMessageChars ? truncateAtSentence(redactText(full), maxMessageChars) : full;
    if (used + text.length > maxChars) return false;
    kept.set(message.seq, text);
    used += text.length + 1;
    return true;
  };
  [...messages].reverse().filter((message) => message.kind === "handback").forEach(add);
  for (const message of [...messages].reverse()) {
    if (!add(message)) break;
  }
  const omitted = messages.length - kept.size;
  const lines = [...kept.entries()].sort(([a], [b]) => a - b).map(([, text]) => text);
  return redactText([...(omitted ? [`(${omitted} earlier message(s) omitted)`] : []), ...lines].join("\n"));
}
