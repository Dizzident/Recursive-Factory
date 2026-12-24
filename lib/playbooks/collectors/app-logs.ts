import { createReadStream, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { getLogDirectory } from "@/lib/logging/logger";
import { capText, oneLine } from "@/lib/playbooks/text";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

const MAX_LINES_SCANNED = 300_000;
const MAX_PATTERNS = 40;
const MAX_MESSAGE_CHARS = 120;
const MAX_ERROR_LABELS = 3;
const MAX_ERROR_LABEL_CHARS = 40;
const MAX_CONFLICT_FILES = 5;
const MAX_CONFLICT_PARTIES = 3;
const MAX_FIELD_CHARS = 100;
/** The one pattern whose metadata is passed on, and only the fields `conflictNote` accepts. */
const CONFLICT_SCOPE = "integration";
const CONFLICT_MESSAGE = "integration merge conflict";
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_-]*$/;
const PATH_LIKE = /^[A-Za-z0-9_.()[\]@-]+(\/[A-Za-z0-9_.()[\]@-]+)*$/;

/** A string that fits the character set, survives redaction unchanged and the length cap; otherwise nothing. */
function safeValue(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== "string" || value.length > MAX_FIELD_CHARS || !pattern.test(value)) {
    return undefined;
  }
  return oneLine(value, MAX_FIELD_CHARS) === value ? value : undefined;
}

interface ConflictDetails {
  sessions: Set<string>;
  targets: Set<string>;
  files: Set<string>;
}

function addConflictDetails(details: ConflictDetails, entry: Record<string, unknown>): void {
  const session = safeValue(entry.sourceSessionId, IDENTIFIER);
  if (session) details.sessions.add(session);
  const target = safeValue(entry.targetBranch, PATH_LIKE);
  if (target) details.targets.add(target);
  for (const file of Array.isArray(entry.files) ? entry.files : []) {
    const path = safeValue(file, PATH_LIKE);
    if (path) details.files.add(path);
  }
}

function formatConflict(details: ConflictDetails | undefined): string {
  if (!details) {
    return "";
  }
  const list = (label: string, values: Set<string>, max: number) =>
    values.size ? `${label}: ${[...values].slice(0, max).join(", ")}${values.size > max ? `, +${values.size - max} more` : ""}` : "";
  const parts = [
    list("sessions", details.sessions, MAX_CONFLICT_PARTIES),
    list("into", details.targets, 1),
    list("files", details.files, MAX_CONFLICT_FILES)
  ].filter(Boolean);
  return parts.length ? ` — ${parts.join("; ")}` : "";
}

/** Error identity from structured fields only (name, code), restricted to identifier-like characters. */
function errorLabel(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const { name, code } = error as { name?: unknown; code?: unknown };
  const parts = [name, code]
    .filter((value): value is string | number => typeof value === "string" || typeof value === "number")
    .map((value) => oneLine(String(value), MAX_ERROR_LABEL_CHARS))
    .filter((value) => /^[\w.:-]+$/.test(value) && !value.includes("[REDACTED]"));
  return parts.length ? parts.join("/") : undefined;
}

interface Pattern {
  level: string;
  scope: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** Error name/code values seen with this message, with counts. Structured fields only; the free-text error message is never passed on. */
  errors: Map<string, number>;
  conflict?: ConflictDetails;
}

/** Log files whose date could contain entries inside the window (`app-YYYY-MM-DD.log`). */
export function logFilesForWindow(dir: string, since: Date, now: Date): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const firstDay = since.toISOString().slice(0, 10);
  const lastDay = now.toISOString().slice(0, 10);
  return readdirSync(dir)
    .map((name) => ({ name, date: name.match(/^app-(\d{4}-\d{2}-\d{2})\.log$/)?.[1] }))
    .filter((entry): entry is { name: string; date: string } => Boolean(entry.date) && entry.date! >= firstDay && entry.date! <= lastDay)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((entry) => join(dir, entry.name));
}

/** Warn/error entries of the last N hours, de-duplicated by message with counts, redacted and size-capped. */
export async function collectAppLogs(context: CollectorContext, logDir: string = getLogDirectory()): Promise<string> {
  const since = new Date(context.now.getTime() - context.playbook.windowHours * 3_600_000);
  const files = logFilesForWindow(logDir, since, context.now);
  if (!files.length) {
    context.markUnavailable?.();
    return `No application log files cover the last ${context.playbook.windowHours} hours.`;
  }

  const patterns = new Map<string, Pattern>();
  let scanned = 0;
  let matched = 0;
  let truncatedScan = false;

  for (const file of files) {
    const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      scanned += 1;
      if (scanned > MAX_LINES_SCANNED) {
        truncatedScan = true;
        lines.close();
        break;
      }
      if (!line.includes('"level":"warn"') && !line.includes('"level":"error"')) {
        continue;
      }
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const level = String(entry.level);
      const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : "";
      if ((level !== "warn" && level !== "error") || !timestamp || Date.parse(timestamp) < since.getTime()) {
        continue;
      }
      // Entries of other projects are not this playbook's business.
      if (typeof entry.projectId === "string" && entry.projectId !== context.project.id) {
        continue;
      }
      matched += 1;
      const scope = typeof entry.scope === "string" ? entry.scope : "app";
      const message = oneLine(String(entry.message ?? ""), MAX_MESSAGE_CHARS);
      const key = `${level}|${scope}|${message}`;
      const label = errorLabel(entry.error);
      let pattern = patterns.get(key);
      if (pattern) {
        pattern.count += 1;
        pattern.lastSeen = timestamp;
      } else {
        pattern = { level, scope: oneLine(scope, 60), message, count: 1, firstSeen: timestamp, lastSeen: timestamp, errors: new Map() };
        patterns.set(key, pattern);
      }
      if (scope === CONFLICT_SCOPE && message === CONFLICT_MESSAGE) {
        pattern.conflict ??= { sessions: new Set(), targets: new Set(), files: new Set() };
        addConflictDetails(pattern.conflict, entry);
      }
      if (label) {
        pattern.errors.set(label, (pattern.errors.get(label) ?? 0) + 1);
      }
    }
    if (truncatedScan) {
      break;
    }
  }

  if (!patterns.size) {
    return `No warnings or errors in the last ${context.playbook.windowHours} hours (${scanned} log lines scanned).`;
  }

  const sorted = [...patterns.values()].sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen));
  const header = `${matched} warn/error entries in ${sorted.length} distinct patterns (${scanned} lines scanned${truncatedScan ? ", scan cut off at the line limit" : ""}). Most frequent first:`;
  const rows = sorted.slice(0, MAX_PATTERNS).map(
    (pattern) =>
      `- [${pattern.level}] ${pattern.scope}: ${pattern.message} (x${pattern.count}, first ${pattern.firstSeen}, last ${pattern.lastSeen})${formatErrors(pattern.errors)}${formatConflict(pattern.conflict)}`
  );
  if (sorted.length > MAX_PATTERNS) {
    rows.push(`…and ${sorted.length - MAX_PATTERNS} less frequent patterns omitted.`);
  }
  return capText([header, ...rows].join("\n"), COLLECTOR_MAX_CHARS, "log summary");
}

function formatErrors(errors: Map<string, number>): string {
  if (!errors.size) {
    return "";
  }
  const top = [...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_ERROR_LABELS);
  const more = errors.size - top.length;
  return ` — errors: ${top.map(([label, count]) => `${label} x${count}`).join(", ")}${more > 0 ? `, +${more} more` : ""}`;
}
