/**
 * The host updater's request that the app start nothing new (docs/HOST_UPDATER.md): `quiesce.json` in the folder the
 * updater writes and the app mounts read-only. While it holds, every project counts as paused (no plan, no new session,
 * `isDispatchPaused`), and the app takes the agent host as away for new work (no resumed or recovered session, no new
 * check of finished work, lib/agent-host/backoff.ts), and no merge (`runIntegration`), scheduled job other than the ones
 * marked `duringUpdate` (`runDueJobsOnce`), playbook run or owners' review (`startPlaybookRun`), workflow step
 * (`advanceRun`) or planning job (`queuePlanJob`) starts. Each reads the request when it would start: what already runs
 * goes on, and a person can still write to an agent or ask an owner (a consult does not pass `startPlaybookRun`; it
 * counts as busy). One-shot investigations are not gated. Nothing is stopped or cut off.
 *
 * Fails open: a file that is missing, cannot be read, is in the future, has ended or asks for longer than three hours
 * counts as no request, so a stale or planted file cannot stop the app for long. The updater then simply finds the app
 * busy and gives up after its own limit.
 */
import { join } from "node:path";

import { exactObject, pastTime, readSmallFile, updaterStatusDir } from "@/lib/host-updater/status";

export const QUIESCE_FILE = "quiesce.json";
/** Longer than the updater asks for (90 minutes of waiting, then the update itself). */
export const MAX_QUIESCE_MS = 3 * 60 * 60_000;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export interface QuiesceRequest {
  since: string;
  until: string;
}

/** The request in force at `now`, if there is one. Never throws. */
export function readQuiesceRequest(now: number = Date.now()): QuiesceRequest | undefined {
  try {
    const { since, until } = exactObject(JSON.parse(readSmallFile(join(updaterStatusDir(), QUIESCE_FILE), 256)), ["since", "until"]);
    if (!pastTime(since, now) || typeof until !== "string" || !TIME.test(until)) return undefined;
    const start = Date.parse(since);
    const end = Date.parse(until);
    if (!(end > now) || end - start > MAX_QUIESCE_MS) return undefined;
    return { since, until };
  } catch {
    return undefined;
  }
}

export function isUpdateQuiesced(now: number = Date.now()): boolean {
  return readQuiesceRequest(now) !== undefined;
}
