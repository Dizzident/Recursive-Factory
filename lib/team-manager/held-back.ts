/**
 * Text a person's owners' chat message reached stays out of later owner prompts (lib/workflows/owners-review). The Team
 * Manager chairs that review, so its findings, prompt and digest hold the same text back.
 */
import { getImprovementTask, getSessionById } from "@/lib/mock-db";
import type { ImprovementTask } from "@/lib/types";

export const HELD_BACK = "(text held back)";

export function isHeldBackTask(task: Pick<ImprovementTask, "askBeforeStart" | "ownerNotes"> | undefined): boolean {
  return Boolean(task?.askBeforeStart?.personInfluenced || task?.ownerNotes?.some((note) => note.includes("(after a person's chat message")));
}

/** The session works on such a task, so its brief, messages and reflection may carry that text. */
export function isHeldBackSession(sessionId: string): boolean {
  return (getSessionById(sessionId)?.dispatchedTaskIds ?? []).some((id) => isHeldBackTask(getImprovementTask(id)));
}
