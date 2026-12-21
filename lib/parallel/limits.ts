/** Defaults and validation for the parallel-session settings. Pure: no database access. */

export const DEFAULT_MAX_PARALLEL_SESSIONS = 2;
export const DEFAULT_GLOBAL_MAX_PARALLEL_SESSIONS = 4;
export const DEFAULT_BACKGROUND_JOB_CAP = 2;
export const DEFAULT_PLAN_LANE_SIZE = 1;
/** Upper bound that keeps a typo (500) from starting a swarm of agents. */
export const MAX_PARALLEL_LIMIT = 32;

/** An integer >= 1 and <= MAX_PARALLEL_LIMIT; anything else (NaN, strings, fractions) becomes the fallback. */
export function normalizeLimit(value: unknown, fallback: number): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.min(MAX_PARALLEL_LIMIT, Math.max(1, Math.floor(numeric)));
}

/** Strict form parsing: undefined when the text is not a whole number between 1 and MAX_PARALLEL_LIMIT. */
export function parseLimitInput(raw: unknown): number | undefined {
  const text = String(raw ?? "").trim();
  if (!/^\d{1,3}$/.test(text)) {
    return undefined;
  }
  const value = Number(text);
  return value >= 1 && value <= MAX_PARALLEL_LIMIT ? value : undefined;
}

/** How many sessions of a project may run now: its own limit, never above the global cap. */
export function clampToGlobalCap(projectLimit: number, globalCap: number): number {
  return Math.max(1, Math.min(normalizeLimit(projectLimit, DEFAULT_MAX_PARALLEL_SESSIONS), normalizeLimit(globalCap, DEFAULT_GLOBAL_MAX_PARALLEL_SESSIONS)));
}

export const PARALLEL_SESSIONS_NOTE =
  "More parallel agents finish the queue sooner, but they use the Claude subscription's limits faster and can produce merge conflicts when they change the same code. The app keeps parallel work on different areas and merges finished branches one at a time.";
