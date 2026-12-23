/**
 * The report the host updater (scripts/host-updater.sh) writes on the server, mounted read-only into the app. The file
 * is treated as untrusted: a regular file only, size-capped, with exactly the expected fields and values. The app only
 * reads it.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";

import { getLogger, serializeError } from "@/lib/logging/logger";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";

export const UPDATER_OUTCOMES = [
  "up_to_date",
  "busy",
  "integration_attention",
  "no_record",
  "update_waiting",
  "integration_unavailable",
  "check_failed"
] as const;
export type UpdaterOutcome = (typeof UPDATER_OUTCOMES)[number];

export interface UpdaterReport {
  time: string;
  outcome: UpdaterOutcome;
  /** The newer commit that waits, when there is one. */
  candidate: string | null;
  /** The commit the operator recorded as running. */
  deployed: string | null;
  schemaChanged: boolean | null;
}

export type UpdaterStatus = { state: "missing" } | { state: "rejected" } | { state: "report"; stale: boolean; report: UpdaterReport };

/** Three runs of the 15-minute timer. */
export const UPDATER_STALE_MS = 45 * 60_000;
const MAX_BYTES = 1024;
const FIELDS = ["time", "outcome", "candidate", "deployed", "schemaChanged"];
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const COMMIT = /^[0-9a-f]{40}$/;

const logger = getLogger("host-updater.status");

export function updaterStatusDir(): string {
  return process.env.RF_UPDATER_STATUS_DIR?.trim() || join(dirname(resolveRuntimeDataRoot()), "updater-status");
}

function readReportFile(path: string): string {
  // O_NOFOLLOW refuses a link; O_NONBLOCK keeps a pipe from holding the page.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1 || stat.size > MAX_BYTES) throw new Error("not a small regular file");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > MAX_BYTES) throw new Error("not a small regular file");
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

function parseReport(text: string, now: number): UpdaterReport {
  const value = JSON.parse(text) as Record<string, unknown> | null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  if (Object.keys(value).length !== FIELDS.length || !FIELDS.every((field) => Object.hasOwn(value, field))) throw new Error("unexpected fields");
  const { time, outcome, candidate, deployed, schemaChanged } = value;
  const commit = (entry: unknown) => entry === null || (typeof entry === "string" && COMMIT.test(entry));
  if (typeof time !== "string" || !TIME.test(time) || !(Date.parse(time) <= now)) throw new Error("bad time");
  if (!UPDATER_OUTCOMES.includes(outcome as UpdaterOutcome)) throw new Error("unknown outcome");
  if (!commit(candidate) || !commit(deployed)) throw new Error("bad commit");
  if (schemaChanged !== null && typeof schemaChanged !== "boolean") throw new Error("bad flag");
  return { time, outcome: outcome as UpdaterOutcome, candidate: candidate as string | null, deployed: deployed as string | null, schemaChanged };
}

export function readUpdaterStatus(now: number = Date.now()): UpdaterStatus {
  try {
    const report = parseReport(readReportFile(join(updaterStatusDir(), "status.json")), now);
    return { state: "report", stale: now - Date.parse(report.time) > UPDATER_STALE_MS, report };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    logger.warn("the updater status was rejected", { error: serializeError(error) });
    return { state: "rejected" };
  }
}
