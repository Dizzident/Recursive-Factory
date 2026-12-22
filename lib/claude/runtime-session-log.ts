import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { EVENT_LOG_FILE, prepareEventAppend } from "@/lib/claude/event-log-index";
import type { EventLogContext } from "@/lib/claude/event-log-index";
import type { ClaudeEvent } from "@/lib/claude/types";

interface SnapshotMeta {
  runtimeSessionId: string;
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
  cwd: string;
  authMode?: "cli_login" | "api_key" | "unavailable";
  status: "active" | "detached" | "ended" | "expired";
  createdAt: string;
  updatedAt: string;
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export function resolveRuntimeSessionsRoot(storagePath: string): string {
  return join(storagePath, "runtime-sessions");
}

export function resolveRuntimeSessionSnapshotDir(storagePath: string, runtimeSessionId: string): string {
  return join(resolveRuntimeSessionsRoot(storagePath), runtimeSessionId);
}

export function ensureRuntimeSnapshotDir(snapshotDir: string): void {
  mkdirSync(snapshotDir, { recursive: true, mode: DIR_MODE });
  chmodSync(snapshotDir, DIR_MODE);
}

function appendNdjson(filePath: string, payload: Record<string, unknown>): void {
  appendFileSync(filePath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: FILE_MODE });
  chmodSync(filePath, FILE_MODE);
}

export function appendRuntimeStdin(snapshotDir: string, payload: Record<string, unknown>, at?: string): void {
  appendNdjson(join(snapshotDir, "stdin.ndjson"), {
    at: at || new Date().toISOString(),
    payload
  });
}

export function appendRuntimeStdout(snapshotDir: string, rawLine: string, at?: string): void {
  appendNdjson(join(snapshotDir, "stdout.ndjson"), {
    at: at || new Date().toISOString(),
    line: rawLine
  });
}

export function appendRuntimeEvent(snapshotDir: string, event: ClaudeEvent, context: EventLogContext, at?: string): void {
  const recordStart = prepareEventAppend(snapshotDir, context);
  appendNdjson(join(snapshotDir, EVENT_LOG_FILE), {
    at: at || new Date().toISOString(),
    event
  });
  recordStart();
}

export function writeRuntimeSnapshotMeta(snapshotDir: string, meta: SnapshotMeta): void {
  const filePath = join(snapshotDir, "meta.json");
  writeFileSync(filePath, JSON.stringify(meta, null, 2), { encoding: "utf8", mode: FILE_MODE });
  chmodSync(filePath, FILE_MODE);
}

export function loadRuntimeSnapshotLines(snapshotDir: string): {
  stdin: string[];
  stdout: string[];
  events: string[];
} {
  const readLines = (fileName: string) => {
    const filePath = join(snapshotDir, fileName);
    if (!existsSync(filePath)) {
      return [];
    }
    const content = readFileSync(filePath, "utf8").trim();
    if (!content) {
      return [];
    }
    return content.split("\n");
  };

  return {
    stdin: readLines("stdin.ndjson"),
    stdout: readLines("stdout.ndjson"),
    events: readLines("events.ndjson")
  };
}
