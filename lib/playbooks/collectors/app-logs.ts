import { createReadStream, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { getLogDirectory } from "@/lib/logging/logger";
import { capText, oneLine } from "@/lib/playbooks/text";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

const MAX_LINES_SCANNED = 300_000;
const MAX_PATTERNS = 40;

interface Pattern {
  level: string;
  scope: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  sample?: string;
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
      const message = oneLine(String(entry.message ?? ""), 200);
      const key = `${level}|${scope}|${message}`;
      const errorMessage =
        entry.error && typeof entry.error === "object" && typeof (entry.error as { message?: unknown }).message === "string"
          ? oneLine((entry.error as { message: string }).message, 200)
          : undefined;
      const existing = patterns.get(key);
      if (existing) {
        existing.count += 1;
        existing.lastSeen = timestamp;
        existing.sample ??= errorMessage;
      } else {
        patterns.set(key, { level, scope, message, count: 1, firstSeen: timestamp, lastSeen: timestamp, sample: errorMessage });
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
      `- [${pattern.level}] ${pattern.scope}: ${pattern.message} (x${pattern.count}, first ${pattern.firstSeen}, last ${pattern.lastSeen})${pattern.sample ? ` — ${pattern.sample}` : ""}`
  );
  if (sorted.length > MAX_PATTERNS) {
    rows.push(`…and ${sorted.length - MAX_PATTERNS} less frequent patterns omitted.`);
  }
  return capText([header, ...rows].join("\n"), COLLECTOR_MAX_CHARS, "log summary");
}
