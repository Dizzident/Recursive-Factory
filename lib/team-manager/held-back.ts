/**
 * Text the Team Manager's findings, prompt and digest leave out: what a person's owners' chat message reached (as in
 * lib/workflows/owners-review), and CI watch tasks, whose log excerpts only the project's members read.
 */
import { CI_WATCH_SOURCE, getImprovementTask, getSessionById } from "@/lib/mock-db";
import type { ImprovementTask } from "@/lib/types";

export const HELD_BACK = "(text held back)";

export function isHeldBackTask(task: Pick<ImprovementTask, "askBeforeStart" | "ownerNotes" | "sourceSessionId"> | undefined): boolean {
  return Boolean(task?.sourceSessionId === CI_WATCH_SOURCE || task?.askBeforeStart?.personInfluenced || task?.ownerNotes?.some((note) => note.includes("(after a person's chat message")));
}

/** The session works on such a task, so its brief, messages and reflection may carry that text. */
export function isHeldBackSession(sessionId: string): boolean {
  return (getSessionById(sessionId)?.dispatchedTaskIds ?? []).some((id) => isHeldBackTask(getImprovementTask(id)));
}
