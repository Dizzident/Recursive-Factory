/** How long until the dispatcher looks again without being told to. Pure: no clock, no storage. */
export type ReasonCode =
  | "dispatched"
  | "ready"
  | "nothing_queued"
  | "no_free_slot"
  | "area_conflict"
  | "spend_limit"
  | "decision_pending"
  | "failures"
  | "held"
  | "usage_limit"
  | "host_unreachable"
  | "start_failed"
  | "model_refused"
  | "paused"
  | "tasks_held"
  | "earlier_slice"
  | "process_share";

export const MIN_INTERVAL_MS = 3 * 60_000;
export const MAX_INTERVAL_MS = 60 * 60_000;

/** Codes that mean there is work to start and room for it. */
const ACTIVE: ReadonlySet<ReasonCode> = new Set<ReasonCode>(["dispatched", "ready"]);

export const REASON_TEXT: Record<ReasonCode, string> = {
  dispatched: "Work was just started.",
  ready: "There is work and room for it.",
  nothing_queued: "Nothing is queued.",
  no_free_slot: "No free session slot.",
  area_conflict: "Queued work changes the same code as work in progress.",
  spend_limit: "The Claude budget is reached.",
  decision_pending: "Waiting for a decision from you.",
  failures: "Work failed recently, so the app waits before trying again.",
  held: "The queued tasks are on hold.",
  usage_limit: "The Claude subscription's usage limit is reached.",
  host_unreachable: "The agent host cannot be reached.",
  start_failed: "An approved session could not be started.",
  model_refused: "Claude refused the model that is set. Choose another one under Playbooks, Models and Effort.",
  paused: "New work is paused for this project; work already under way continues.",
  tasks_held: "New tasks are on hold for this project; approved sessions still start.",
  earlier_slice: "The queued work waits for an earlier slice of the same design to be merged.",
  process_share: "The queued work is about the factory's own process, which has had its share of the last 24 hours' work."
};

export interface CadenceInput {
  code: ReasonCode;
  previousIntervalMs?: number;
  /** True for a pass caused by an event (or a person): the backoff starts over. */
  reset: boolean;
  now: Date;
  /** A moment something is known to change (a hold or limit ends). */
  wakeAt?: Date;
}

export function nextCheck(input: CadenceInput): { intervalMs: number; nextCheckAt: Date } {
  const intervalMs =
    ACTIVE.has(input.code) || input.reset || !input.previousIntervalMs
      ? MIN_INTERVAL_MS
      : Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, input.previousIntervalMs * 2));
  let at = input.now.getTime() + intervalMs;
  if (input.wakeAt && input.wakeAt > input.now) {
    at = Math.min(at, input.wakeAt.getTime());
  }
  return { intervalMs, nextCheckAt: new Date(at) };
}
