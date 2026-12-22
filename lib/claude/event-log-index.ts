/**
 * Byte-offset index next to a conversation's `events.ndjson`, so a replay reads only the lines it needs.
 *
 * `events.idx` holds one 8-byte start offset per event (an event is a non-empty line), so the event count is the file
 * size / 8. It is only used to find byte offsets in the log of the same folder, and its content is never sent to anyone.
 * It is derived data: it is checked against the log before use and rebuilt on any difference, and when it cannot be
 * written the log is scanned instead. Only the agent host writes these files.
 */
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";

import type { ClaudeEvent } from "@/lib/claude/types";
import { getLogger, serializeError } from "@/lib/logging/logger";

/** Ids for the logs of every rebuild, drop and read failure. */
export interface EventLogContext {
  sessionId: string;
  runtimeSessionId: string;
}

const logger = getLogger("claude.event-log-index");

export const EVENT_LOG_FILE = "events.ndjson";
export const EVENT_INDEX_FILE = "events.idx";

const FILE_MODE = 0o600;
const ENTRY_BYTES = 8;
const SCAN_CHUNK_BYTES = 64 * 1024;
const NEWLINE = 10;

/** Folders whose index was checked in full by this process, with the two files as they looked then. */
const globalIndex = globalThis as typeof globalThis & { __rfEventIndexStamps?: Map<string, string> };
const verified = (globalIndex.__rfEventIndexStamps ??= new Map<string, string>());

/** Tests use this to act like a new host process. */
export function resetEventLogIndexCacheForTests(): void {
  verified.clear();
}

type IndexState =
  | { kind: "empty" }
  | { kind: "indexed" }
  /** The index cannot be rebuilt or written: the line starts found in the log, held in memory only. */
  | { kind: "scanned"; starts: number[] };

const logPath = (dir: string) => join(dir, EVENT_LOG_FILE);
const indexPath = (dir: string) => join(dir, EVENT_INDEX_FILE);

function withFile<T>(path: string, run: (fd: number, size: number) => T): T {
  const fd = openSync(path, "r");
  try {
    return run(fd, fstatSync(fd).size);
  } finally {
    closeSync(fd);
  }
}

/** The bytes [from, to); shorter when the file ends first. */
function readRange(fd: number, from: number, to: number): Buffer {
  const buffer = Buffer.alloc(Math.max(0, to - from));
  let done = 0;
  while (done < buffer.length) {
    const read = readSync(fd, buffer, done, buffer.length - done, from + done);
    if (read === 0) {
      break;
    }
    done += read;
  }
  return buffer.subarray(0, done);
}

/** Where every non-empty line starts, found chunk by chunk without parsing. `torn`: the last line has no newline. */
function scanLog(path: string): { starts: number[]; torn: boolean } {
  return withFile(path, (fd, size) => {
    const starts: number[] = [];
    let lineStart = 0;
    for (let position = 0; position < size; position += SCAN_CHUNK_BYTES) {
      const chunk = readRange(fd, position, Math.min(size, position + SCAN_CHUNK_BYTES));
      for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, at + 1)) {
        const end = position + at;
        if (end > lineStart) {
          starts.push(lineStart);
        }
        lineStart = end + 1;
      }
    }
    const torn = size > lineStart;
    if (torn) {
      starts.push(lineStart);
    }
    return { starts, torn };
  });
}

function encodeEntries(starts: number[]): Buffer {
  const buffer = Buffer.alloc(starts.length * ENTRY_BYTES);
  starts.forEach((start, index) => buffer.writeBigUInt64LE(BigInt(start), index * ENTRY_BYTES));
  return buffer;
}

function fileStamp(path: string): string {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "none";
}

const folderStamp = (dir: string) => `${fileStamp(logPath(dir))}|${fileStamp(indexPath(dir))}`;

/** Removes the index so that it is rebuilt later. */
function dropIndex(dir: string, context: EventLogContext, reason: string): void {
  verified.delete(dir);
  try {
    if (!existsSync(indexPath(dir))) {
      return;
    }
    unlinkSync(indexPath(dir));
    logger.warn("event index dropped", { ...context, reason });
  } catch (error) {
    logger.error("could not drop the event index", { ...context, reason, error: serializeError(error) });
  }
}

/** The only place that creates the index: a private temporary file, renamed over the old one. */
function rebuildIndex(dir: string, starts: number[], context: EventLogContext, reason: string): boolean {
  const tempPath = `${indexPath(dir)}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, encodeEntries(starts), { mode: FILE_MODE });
    chmodSync(tempPath, FILE_MODE);
    renameSync(tempPath, indexPath(dir));
    logger.info("event index rebuilt", { ...context, reason, events: starts.length });
    return true;
  } catch (error) {
    logger.error("could not rebuild the event index", { ...context, reason, error: serializeError(error) });
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch (cleanupError) {
      logger.error("could not remove a temporary event index", { ...context, error: serializeError(cleanupError) });
    }
    dropIndex(dir, context, "rebuild failed");
    return false;
  }
}

/**
 * Makes sure the folder's index matches its log: a full comparison the first time, after a change made elsewhere, or
 * when `force` is set. A torn last line (a crash in the middle of a write) is ended with a newline on the way.
 */
function syncIndex(dir: string, context: EventLogContext, force = false): IndexState {
  if (!existsSync(logPath(dir))) {
    dropIndex(dir, context, "no event log");
    return { kind: "empty" };
  }
  if (!force && verified.get(dir) === folderStamp(dir)) {
    return { kind: "indexed" };
  }
  verified.delete(dir);
  const { starts, torn } = scanLog(logPath(dir));
  if (torn) {
    try {
      appendFileSync(logPath(dir), "\n");
      logger.warn("ended a torn last line of the event log", { ...context, offset: starts.length - 1 });
    } catch (error) {
      logger.error("could not end a torn last line of the event log", { ...context, error: serializeError(error) });
    }
  }

  let matches = false;
  let reason = "missing";
  try {
    if (existsSync(indexPath(dir))) {
      matches = readFileSync(indexPath(dir)).equals(encodeEntries(starts));
      reason = "did not match the log";
      if (matches) {
        chmodSync(indexPath(dir), FILE_MODE);
      }
    }
  } catch (error) {
    matches = false;
    reason = "unreadable";
    logger.error("could not read the event index", { ...context, error: serializeError(error) });
  }
  if (!matches && !rebuildIndex(dir, starts, context, reason)) {
    return { kind: "scanned", starts };
  }
  verified.set(dir, folderStamp(dir));
  return { kind: "indexed" };
}

/** True when the bytes are exactly one newline-terminated line (followed at most by empty lines). */
function isOneLine(segment: Buffer): boolean {
  const newline = segment.indexOf(NEWLINE);
  return newline > 0 && segment.subarray(newline + 1).every((byte) => byte === NEWLINE);
}

/**
 * Lines of the events [from, from + limit) by the given line starts, reading only their bytes. Every start must begin a
 * line, and each pair (the last one with the end of the file) must bound exactly one complete line; else `null`.
 */
function readByStarts(dir: string, count: number, startAt: (from: number, to: number) => number[], from: number, limit: number): string[] | null {
  return withFile(logPath(dir), (fd, size) => {
    if (count === 0) {
      return readRange(fd, 0, size).every((byte) => byte === NEWLINE) ? [] : null;
    }
    // Past the last event there is nothing to return, but the index must still agree with the end of the file.
    const first = Math.min(from, count - 1);
    const last = Math.min(count, from >= count ? count : from + limit);
    const starts = startAt(first, Math.min(count, last + 1));
    const end = last < count ? starts[last - first]! : size;
    const begin = starts[0]!;
    if (begin < 0 || begin >= end || end > size) {
      return null;
    }
    // One byte before the range (all of the file's head for the first event) shows that it starts a line.
    const head = first === 0 ? 0 : begin - 1;
    const bytes = readRange(fd, head, end);
    if (first === 0 ? !bytes.subarray(0, begin).every((byte) => byte === NEWLINE) : bytes[0] !== NEWLINE) {
      return null;
    }
    const lines: string[] = [];
    for (let index = first; index < last; index += 1) {
      const lineStart = starts[index - first]!;
      const lineEnd = index + 1 < count ? starts[index + 1 - first]! : size;
      if (lineStart >= lineEnd || lineEnd > end) {
        return null;
      }
      const segment = bytes.subarray(lineStart - head, lineEnd - head);
      if (!isOneLine(segment)) {
        return null;
      }
      lines.push(segment.toString("utf8", 0, segment.indexOf(NEWLINE)));
    }
    return from >= count ? [] : lines;
  });
}

function indexedCount(dir: string): number | null {
  const size = statSync(indexPath(dir)).size;
  return size % ENTRY_BYTES === 0 ? size / ENTRY_BYTES : null;
}

function readThroughIndex(dir: string, from: number, limit: number): string[] | null {
  const count = indexedCount(dir);
  if (count === null) {
    return null;
  }
  return withFile(indexPath(dir), (fd) =>
    readByStarts(
      dir,
      count,
      (first, to) => {
        const bytes = readRange(fd, first * ENTRY_BYTES, to * ENTRY_BYTES);
        return Array.from({ length: to - first }, (_, index) => Number(bytes.readBigUInt64LE(index * ENTRY_BYTES)));
      },
      from,
      limit
    )
  );
}

/** Number of events in the folder's log. */
export function countEventLines(dir: string, context: EventLogContext): number {
  try {
    const state = syncIndex(dir, context);
    if (state.kind !== "indexed") {
      return state.kind === "empty" ? 0 : state.starts.length;
    }
    return indexedCount(dir) ?? scanLog(logPath(dir)).starts.length;
  } catch (error) {
    logger.error("could not count the events of a log", { ...context, error: serializeError(error) });
    throw error;
  }
}

/** The raw lines of up to `limit` events from offset `fromOffset`. */
export function readEventLines(dir: string, fromOffset: number, limit: number, context: EventLogContext): string[] {
  const from = Math.max(0, Math.floor(fromOffset));
  try {
    let state = syncIndex(dir, context);
    if (state.kind === "indexed") {
      const lines = readThroughIndex(dir, from, limit);
      if (lines) {
        return lines;
      }
      logger.warn("event index did not match the log on read", { ...context, offset: from });
      state = syncIndex(dir, context, true);
      const retried = state.kind === "indexed" ? readThroughIndex(dir, from, limit) : null;
      if (retried) {
        return retried;
      }
    }
    if (state.kind === "empty") {
      return [];
    }
    const starts = state.kind === "scanned" ? state.starts : scanLog(logPath(dir)).starts;
    const lines = readByStarts(dir, starts.length, (first, to) => starts.slice(first, to), from, limit);
    if (!lines) {
      throw new Error("The event log changed while it was read.");
    }
    return lines;
  } catch (error) {
    logger.error("could not read the event log", { ...context, offset: from, error: serializeError(error) });
    throw error;
  }
}

/** Parses one logged line. An unreadable one returns null; the parse error is not logged because it can quote the line. */
export function parseEventLine(line: string, offset: number, context: EventLogContext): { at: string; event: ClaudeEvent } | null {
  try {
    return JSON.parse(line) as { at: string; event: ClaudeEvent };
  } catch {
    logger.error("unreadable line in the event log", { ...context, offset });
    return null;
  }
}

/** True when the last indexed line ends exactly at the end of the log. */
function indexReachesLogEnd(dir: string): boolean {
  const count = indexedCount(dir);
  return count !== null && readThroughIndex(dir, count, 1) !== null;
}

/**
 * Call around appending one line to the log: checks (or creates) the index first; the returned function records the new
 * line's start afterwards. Index trouble never stops the event from being logged.
 */
export function prepareEventAppend(dir: string, context: EventLogContext): () => void {
  let start: number | undefined;
  try {
    let state = syncIndex(dir, context);
    if (state.kind === "indexed" && !indexReachesLogEnd(dir)) {
      logger.warn("event index did not reach the end of the log", { ...context });
      state = syncIndex(dir, context, true);
    }
    if (state.kind === "indexed") {
      start = statSync(logPath(dir)).size;
    } else if (state.kind === "empty" && rebuildIndex(dir, [], context, "new log")) {
      start = 0;
    }
  } catch (error) {
    logger.error("could not check the event index", { ...context, error: serializeError(error) });
    dropIndex(dir, context, "check failed");
  }

  return () => {
    if (start === undefined) {
      dropIndex(dir, context, "not usable for this append");
      return;
    }
    try {
      appendFileSync(indexPath(dir), encodeEntries([start]), { mode: FILE_MODE });
      chmodSync(indexPath(dir), FILE_MODE);
      verified.set(dir, folderStamp(dir));
    } catch (error) {
      logger.error("could not write the event index", { ...context, error: serializeError(error) });
      dropIndex(dir, context, "write failed");
    }
  };
}
