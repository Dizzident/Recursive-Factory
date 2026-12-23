/**
 * "Something changed, look at the queue" notifications. Dependency-free on purpose: the data layer emits them, and
 * importing the dispatcher from there would be a cycle. Nothing happens until startup subscribes the controller.
 */
export type DispatchEventKind =
  | "session_ended"
  | "integrated"
  | "tasks_queued"
  | "decision_answered"
  | "settings_changed"
  | "spend_window"
  /** A batch planned outside the dispatch lock finished planning, or failed to. */
  | "planned"
  | "boot";

/** Used for changes that concern every project (the global session cap). */
export const ALL_PROJECTS = "*";

export interface DispatchEvent {
  projectId: string;
  kind: DispatchEventKind;
}

type Listener = (event: DispatchEvent) => void;

// Shared across module copies (Next.js may load a module more than once).
const globalEvents = globalThis as typeof globalThis & { __rfDispatchListeners?: Set<Listener> };
const listeners = (globalEvents.__rfDispatchListeners ??= new Set<Listener>());

export function emitDispatchEvent(projectId: string, kind: DispatchEventKind): void {
  for (const listener of listeners) {
    try {
      listener({ projectId, kind });
    } catch {
      // A listener must never break the write that announced the change; the fallback check covers a lost event.
    }
  }
}

export function onDispatchEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetDispatchListenersForTests(): void {
  listeners.clear();
}
