/**
 * Runs dispatcher passes: soon after something changes (debounced, one pass at a time per project), and otherwise on a
 * per-project fallback timer whose interval follows lib/dispatch/cadence.ts. Deterministic: no Claude calls here.
 */
import { listAutopilotProjectIds } from "@/lib/autonomy/policy-store";
import { nextCheck, MAX_INTERVAL_MS } from "@/lib/dispatch/cadence";
import { ALL_PROJECTS, onDispatchEvent } from "@/lib/dispatch/events";
import type { DispatchEvent } from "@/lib/dispatch/events";
import { runProjectPass } from "@/lib/dispatch/pass";
import type { PassOutcome } from "@/lib/dispatch/pass";
import { readDispatcherStatus, writeDispatcherStatus } from "@/lib/dispatch/status";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSystemSettings } from "@/lib/mock-db";

const logger = getLogger("dispatch.controller");

export const DEBOUNCE_MS = 15_000;

export type Trigger = "event" | "timer" | "manual";

export interface ControllerDeps {
  runPass?: (projectId: string, options: { force?: boolean }) => Promise<PassOutcome | undefined>;
  listProjects?: () => string[];
  /** Automatic passes stop while the scheduler is switched off; a person's check still runs. */
  enabled?: () => boolean;
  debounceMs?: number;
}

interface ProjectState {
  debounce?: ReturnType<typeof setTimeout>;
  fallback?: ReturnType<typeof setTimeout>;
  running: boolean;
  /** What asked for another pass while one was running. */
  rerun?: Trigger;
  intervalMs?: number;
}

const rank: Record<Trigger, number> = { timer: 0, event: 1, manual: 2 };

export function createDispatchController(deps: ControllerDeps = {}) {
  const runPass = deps.runPass ?? runProjectPass;
  const listProjects = deps.listProjects ?? listAutopilotProjectIds;
  const enabled = deps.enabled ?? (() => getSystemSettings().schedulerEnabled);
  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
  const states = new Map<string, ProjectState>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let unsubscribe: (() => void) | undefined;

  const stateOf = (projectId: string): ProjectState => {
    let state = states.get(projectId);
    if (!state) {
      state = { running: false };
      states.set(projectId, state);
    }
    return state;
  };

  function later(ms: number, work: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      timers.delete(timer);
      work();
    }, Math.max(0, ms));
    timer.unref?.();
    timers.add(timer);
    return timer;
  }

  function cancel(timer: ReturnType<typeof setTimeout> | undefined): void {
    if (timer) {
      clearTimeout(timer);
      timers.delete(timer);
    }
  }

  function arm(projectId: string, at: Date): void {
    const state = stateOf(projectId);
    cancel(state.fallback);
    state.fallback = later(at.getTime() - Date.now(), () => void run(projectId, "timer"));
  }

  async function run(projectId: string, trigger: Trigger): Promise<void> {
    const state = stateOf(projectId);
    if (state.running) {
      if (!state.rerun || rank[trigger] > rank[state.rerun]) state.rerun = trigger;
      return;
    }
    state.running = true;
    cancel(state.fallback);
    state.fallback = undefined;
    try {
      if (trigger !== "manual" && !enabled()) {
        arm(projectId, new Date(Date.now() + MAX_INTERVAL_MS));
        return;
      }
      let outcome: PassOutcome | undefined;
      try {
        outcome = await runPass(projectId, { force: trigger === "manual" });
        if (!outcome) return;
      } catch (error) {
        logger.error("dispatch pass failed", { projectId, trigger, error: serializeError(error) });
      }
      const code = outcome?.code ?? "failures";
      const now = new Date();
      const next = nextCheck({ code, previousIntervalMs: state.intervalMs, reset: trigger !== "timer" && Boolean(outcome), now, wakeAt: outcome?.wakeAt });
      state.intervalMs = next.intervalMs;
      writeDispatcherStatus(projectId, {
        lastCheckAt: now.toISOString(),
        nextCheckAt: next.nextCheckAt.toISOString(),
        intervalMs: next.intervalMs,
        code,
        queueDepth: outcome?.queueDepth ?? 0
      });
      logger.info("dispatch pass", { projectId, trigger, code, queueDepth: outcome?.queueDepth, nextCheckAt: next.nextCheckAt.toISOString() });
      arm(projectId, next.nextCheckAt);
    } catch (error) {
      logger.error("dispatch scheduling failed", { projectId, error: serializeError(error) });
    } finally {
      state.running = false;
      const rerun = state.rerun;
      state.rerun = undefined;
      if (rerun) void run(projectId, rerun);
    }
  }

  /** Events within the window share one pass; the window starts at the first, so a steady stream cannot starve it. */
  function handle(event: DispatchEvent): void {
    for (const projectId of event.projectId === ALL_PROJECTS ? listProjects() : [event.projectId]) {
      const state = stateOf(projectId);
      if (state.debounce) continue;
      logger.debug("dispatch requested", { projectId, event: event.kind });
      state.debounce = later(debounceMs, () => {
        state.debounce = undefined;
        void run(projectId, "event");
      });
    }
  }

  /** The daily and monthly budget windows both start at a UTC midnight. */
  function armRollover(): void {
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    later(midnight - now.getTime() + 1000, () => {
      handle({ projectId: ALL_PROJECTS, kind: "spend_window" });
      armRollover();
    });
  }

  return {
    handle,
    /** Runs a pass now, in the background. */
    runNow(projectId: string): void {
      void run(projectId, "manual");
    },
    /** Subscribes to events, restores the stored timers and looks at every project once after `bootDelayMs`. */
    start(bootDelayMs = 0): void {
      if (unsubscribe) return;
      unsubscribe = onDispatchEvent(handle);
      for (const projectId of listProjects()) {
        const stored = readDispatcherStatus(projectId);
        if (stored) {
          stateOf(projectId).intervalMs = stored.intervalMs;
          // Never before the boot delay: the agent host is reconciled first.
          arm(projectId, new Date(Math.max(Date.parse(stored.nextCheckAt), Date.now() + bootDelayMs)));
        }
      }
      armRollover();
      later(bootDelayMs, () => handle({ projectId: ALL_PROJECTS, kind: "boot" }));
    },
    stop(): void {
      unsubscribe?.();
      unsubscribe = undefined;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      states.clear();
    }
  };
}

export type DispatchController = ReturnType<typeof createDispatchController>;

// One per process, shared by the startup hook and the route bundles.
const globalController = globalThis as typeof globalThis & { __rfDispatchController?: DispatchController };

export function getDispatchController(): DispatchController {
  return (globalController.__rfDispatchController ??= createDispatchController());
}
