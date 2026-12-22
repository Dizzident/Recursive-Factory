/**
 * Plays transitions as two frames that CSS transitions join: tokens first stand where they were, then where they are.
 * No animation when motion is reduced, the tab is hidden, or it has just come back. Framework-free and testable.
 */
import { MAX_TOKENS } from "@/lib/workflows/view/model";
import type { Graph, Token } from "@/lib/workflows/view/model";
import { diffTokens } from "@/lib/workflows/view/sequence";
import type { Transition } from "@/lib/workflows/view/sequence";

export interface PlacedToken extends Token {
  /** The step the token is drawn at in this frame. */
  at: string;
  moving?: "move" | "handback" | "exit" | "enter";
}

export const MOVE_MS = 700;
const START_DELAY_MS = 30;

export interface ControllerOptions {
  graph: Graph;
  onFrame: (tokens: PlacedToken[]) => void;
  reducedMotion?: () => boolean;
  hidden?: () => boolean;
  setTimeout?: (work: () => void, ms: number) => unknown;
  clearTimeout?: (handle: never) => void;
}

export function createTokenAnimator(options: ControllerOptions) {
  const schedule = options.setTimeout ?? ((work: () => void, ms: number) => setTimeout(work, ms));
  const unschedule = (options.clearTimeout ?? clearTimeout) as (handle: unknown) => void;
  const timers = new Set<unknown>();
  let current: Token[] | undefined;
  let catchUp = false;
  let disposed = false;

  const stop = () => {
    for (const timer of timers) unschedule(timer);
    timers.clear();
  };
  const later = (ms: number, work: () => void) => {
    const handle = schedule(() => {
      timers.delete(handle);
      work();
    }, ms);
    timers.add(handle);
  };
  const settled = (tokens: Token[]): PlacedToken[] => tokens.map((token) => ({ ...token, at: token.stepId }));

  function update(next: Token[]): Transition[] {
    if (disposed) return [];
    const tokens = next.slice(0, MAX_TOKENS);
    const previous = current;
    current = tokens;
    stop();
    const hidden = options.hidden?.() ?? false;
    const still = !previous || hidden || catchUp || (options.reducedMotion?.() ?? false);
    catchUp = hidden;
    if (hidden) return [];
    if (still) {
      options.onFrame(settled(tokens));
      return [];
    }
    const transitions = diffTokens(previous, tokens, options.graph);
    if (transitions.every((entry) => entry.kind === "stay")) {
      options.onFrame(settled(tokens));
      return transitions;
    }
    options.onFrame(
      transitions.map((entry) =>
        entry.kind === "move" || entry.kind === "handback"
          ? { ...entry.token, at: entry.from, moving: entry.kind }
          : { ...entry.token, at: entry.token.stepId, moving: entry.kind === "stay" ? undefined : entry.kind }
      )
    );
    later(START_DELAY_MS, () => {
      options.onFrame(
        transitions.map((entry) => ({
          ...entry.token,
          at: entry.kind === "exit" ? (entry.to ?? entry.token.stepId) : entry.token.stepId,
          moving: entry.kind === "stay" ? undefined : entry.kind
        }))
      );
      later(MOVE_MS, () => options.onFrame(settled(tokens)));
    });
    return transitions;
  }

  return {
    update,
    /** The tab was hidden: stop moving, and draw the next picture without movement. */
    pause(): void {
      stop();
      catchUp = true;
    },
    pendingTimers: () => timers.size,
    dispose(): void {
      disposed = true;
      stop();
    }
  };
}
