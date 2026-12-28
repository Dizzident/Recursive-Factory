/**
 * What the host updater (scripts/host-updater.sh) writes on the server, mounted read-only into the app: the outcome of
 * its last pass (`status.json`), the updates it made (`history.json`) and its request that the app start nothing new
 * (`quiesce.json`, lib/host-updater/quiesce.ts). Every file is treated as untrusted: a regular file only, size-capped,
 * with exactly the expected fields and values. The app only reads them.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";

import { getLogger, serializeError } from "@/lib/logging/logger";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";

/** What a pass found or did. The same list is in scripts/host-updater.sh (`report`); a test compares them. */
export const UPDATER_OUTCOMES = [
  "up_to_date",
  "busy",
  "quiescing",
  "gave_up_waiting",
  "updating",
  "rolled_back",
  "stopped_after_failures",
  "needs_person",
  "ci_waiting",
  "ci_failed",
  "github_unreachable",
  "switched_off",
  "policy_off",
  "no_record",
  "hand_deploy_seen",
  "main_rewritten",
  "disk_low",
  "check_failed",
  "nothing_running",
  "hand_deploy_running",
  "door_waiting",
  "door_unchecked",
  "door_unavailable"
] as const;
export type UpdaterOutcome = (typeof UPDATER_OUTCOMES)[number];

export interface UpdaterReport {
  time: string;
  outcome: UpdaterOutcome;
  /** The newer commit of `main` the pass looked at, when there is one. */
  candidate: string | null;
  /** The commit the updater recorded as running. */
  deployed: string | null;
  /** Whether the candidate has another data schema version than the running app. */
  schemaChanged: boolean | null;
  /** Copies of the database that failed versions left (`failed-*`): kept until a person deletes them. */
  savedCopies: number;
  savedCopiesMb: number;
}

export type UpdaterStatus = { state: "missing" } | { state: "rejected" } | { state: "report"; stale: boolean; report: UpdaterReport };

/** How an update ended. `aborted`: stopped before the new version was started (a failed build), so nothing was undone. */
export const UPDATE_RESULTS = ["deployed", "rolled_back", "rollback_failed", "aborted"] as const;
export type UpdateResult = (typeof UPDATE_RESULTS)[number];

/** Why an update did not go through: the reasons scripts/host-updater.sh passes to `rollback` and `end_update`; a test compares them. */
export const UPDATE_FAILURES = [
  "build_failed",
  "interrupted",
  "start_failed",
  "login_page",
  "data_version",
  "scheduler",
  "agent_host",
  "isolation_check",
  "network_check",
  "crashed_after_start",
  "host_update_failed",
  "unsafe_mounts"
] as const;
export type UpdateFailure = (typeof UPDATE_FAILURES)[number];

/** Each failure in plain words, for the page, the notice and the digest. */
export const FAILURE_TEXT: Record<UpdateFailure, string> = {
  build_failed: "the new version could not be built",
  interrupted: "the update was cut off twice, by a crash, a restart or a power cut",
  start_failed: "the new version did not start",
  login_page: "the new version's sign-in page did not answer",
  data_version: "the new version could not bring the app's data up to date",
  scheduler: "the new version's timed jobs did not run",
  agent_host: "the new version could not reach the part of the app that runs the agents",
  isolation_check: "a safety check failed: the agents might have been able to reach a key they must never see",
  network_check: "a safety check failed: the agents might have been able to reach the app directly",
  crashed_after_start: "the new version stopped or restarted in its first ten minutes",
  host_update_failed: "the part of the app that runs the agents could not be updated",
  unsafe_mounts: "a safety check failed: a folder the app uses on the server was not as expected"
};

export interface UpdateRecord {
  /** `<start, compact UTC>-<first 12 digits of the new commit>`. */
  id: string;
  from: string;
  to: string;
  startedAt: string;
  endedAt: string;
  result: UpdateResult;
  reason: UpdateFailure | null;
  /** The agent host was replaced too (its code changed). */
  hostUpdated: boolean;
  /** The database was put back to the backup taken before the update. */
  dataRestored: boolean;
  /** With `dataRestored`: the copy of the database as the new version left it, in the data volume's backups folder. */
  savedCopy: string | null;
}

export type UpdaterHistory = { state: "missing" } | { state: "rejected" } | { state: "history"; updates: UpdateRecord[] };

/** Twelve runs of the 5-minute timer. */
export const UPDATER_STALE_MS = 60 * 60_000;
/** An update reports "updating" at each step; its longest step, the agent host's drain, waits up to 12 hours for a turn. */
export const UPDATING_STALE_MS = 13 * 60 * 60_000;
const MAX_BYTES = 1024;
const MAX_HISTORY_BYTES = 16 * 1024;
export const MAX_HISTORY = 20;
const FIELDS = ["time", "outcome", "candidate", "deployed", "schemaChanged", "savedCopies", "savedCopiesMb"];
const RECORD_FIELDS = ["id", "from", "to", "startedAt", "endedAt", "result", "reason", "hostUpdated", "dataRestored", "savedCopy"];
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const COMMIT = /^[0-9a-f]{40}$/;
const UPDATE_ID = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/;
const SAVED_COPY = /^failed-\d{8}T\d{6}Z-[0-9a-f]{12}\.sqlite$/;

const logger = getLogger("host-updater.status");

export function updaterStatusDir(): string {
  return process.env.RF_UPDATER_STATUS_DIR?.trim() || join(dirname(resolveRuntimeDataRoot()), "updater-status");
}

/** A small regular file, read without following a link and without waiting on a pipe; throws on anything else. */
export function readSmallFile(path: string, maxBytes: number): string {
  // O_NOFOLLOW refuses a link; O_NONBLOCK keeps a pipe from holding the page.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1 || stat.size > maxBytes) throw new Error("not a small regular file");
    const buffer = Buffer.alloc(maxBytes + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > maxBytes) throw new Error("not a small regular file");
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

/** A JSON object with exactly these keys, else it throws. */
export function exactObject(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  if (Object.keys(value).length !== fields.length || !fields.every((field) => Object.hasOwn(value, field))) throw new Error("unexpected fields");
  return value as Record<string, unknown>;
}

/** A time in the script's format that is not in the future. */
export function pastTime(value: unknown, now: number): value is string {
  return typeof value === "string" && TIME.test(value) && Date.parse(value) <= now;
}

function parseReport(text: string, now: number): UpdaterReport {
  const { time, outcome, candidate, deployed, schemaChanged, savedCopies, savedCopiesMb } = exactObject(JSON.parse(text), FIELDS);
  const commit = (entry: unknown) => entry === null || (typeof entry === "string" && COMMIT.test(entry));
  if (!pastTime(time, now)) throw new Error("bad time");
  if (!UPDATER_OUTCOMES.includes(outcome as UpdaterOutcome)) throw new Error("unknown outcome");
  if (!commit(candidate) || !commit(deployed)) throw new Error("bad commit");
  if (schemaChanged !== null && typeof schemaChanged !== "boolean") throw new Error("bad flag");
  const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  if (!count(savedCopies) || !count(savedCopiesMb)) throw new Error("bad count");
  return { time, outcome: outcome as UpdaterOutcome, candidate: candidate as string | null, deployed: deployed as string | null, schemaChanged, savedCopies, savedCopiesMb };
}

function parseRecord(value: unknown, now: number): UpdateRecord {
  const { id, from, to, startedAt, endedAt, result, reason, hostUpdated, dataRestored, savedCopy } = exactObject(value, RECORD_FIELDS);
  if (typeof id !== "string" || !UPDATE_ID.test(id)) throw new Error("bad id");
  if (typeof from !== "string" || !COMMIT.test(from) || typeof to !== "string" || !COMMIT.test(to)) throw new Error("bad commit");
  if (!id.endsWith(`-${to.slice(0, 12)}`)) throw new Error("id and commit differ");
  if (!pastTime(startedAt, now) || !pastTime(endedAt, now) || endedAt < startedAt) throw new Error("bad time");
  if (!UPDATE_RESULTS.includes(result as UpdateResult)) throw new Error("unknown result");
  if (result === "deployed" ? reason !== null : !UPDATE_FAILURES.includes(reason as UpdateFailure)) throw new Error("bad reason");
  if (typeof hostUpdated !== "boolean" || typeof dataRestored !== "boolean") throw new Error("bad flag");
  if (dataRestored ? typeof savedCopy !== "string" || !SAVED_COPY.test(savedCopy) : savedCopy !== null) throw new Error("bad copy");
  return { id, from, to, startedAt, endedAt, result: result as UpdateResult, reason: reason as UpdateFailure | null, hostUpdated, dataRestored, savedCopy: savedCopy as string | null };
}

function rejected(what: string, error: unknown): { state: "missing" } | { state: "rejected" } {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
  logger.warn(`the updater ${what} was rejected`, { error: serializeError(error) });
  return { state: "rejected" };
}

export function readUpdaterStatus(now: number = Date.now()): UpdaterStatus {
  try {
    const report = parseReport(readSmallFile(join(updaterStatusDir(), "status.json"), MAX_BYTES), now);
    const limit = report.outcome === "updating" ? UPDATING_STALE_MS : UPDATER_STALE_MS;
    return { state: "report", stale: now - Date.parse(report.time) > limit, report };
  } catch (error) {
    return rejected("status", error);
  }
}

/** The updates the updater made, newest first. One entry that cannot be read rejects the whole file. */
export function readUpdaterHistory(now: number = Date.now()): UpdaterHistory {
  try {
    const { updates } = exactObject(JSON.parse(readSmallFile(join(updaterStatusDir(), "history.json"), MAX_HISTORY_BYTES)), ["updates"]);
    if (!Array.isArray(updates) || updates.length > MAX_HISTORY) throw new Error("not a list");
    const records = updates.map((entry) => parseRecord(entry, now));
    if (new Set(records.map((record) => record.id)).size !== records.length) throw new Error("repeated id");
    return { state: "history", updates: records.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0)) };
  } catch (error) {
    return rejected("history", error);
  }
}
