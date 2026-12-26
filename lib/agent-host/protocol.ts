/**
 * Control protocol between the web app (client) and the agent host (server): JSON lines over a Unix domain socket.
 * Every frame is one JSON object on one line and carries the protocol version `v`.
 *
 *   request   { v, id, op, ...params }
 *   response  { v, id, ok: true, result } | { v, id, ok: false, error: { code, message } }
 *   push      { v, id, push: "event", offset, at, event } | { v, id, push: "state", state } | { v, id, push: "end", reason }
 *             (`id` is the id of the `subscribe` request the push belongs to)
 *
 * Bump PROTOCOL_VERSION for any change an older peer would misread. The peers refuse to talk across versions: the
 * host answers a foreign version with a `protocol_mismatch` error carrying its own version, and the client reports
 * `ProtocolMismatch` instead of guessing.
 */
import type { ClaudeEvent } from "@/lib/claude/types";
import type { PlaybookEffort } from "@/lib/types";

export const PROTOCOL_VERSION = 1;
/** One frame (a Claude event with a large tool result can be big) must fit in this many bytes. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** Sent into a resumed conversation. The execution prompt is never re-sent (it made agents redo finished work). */
export const CONTINUATION_MESSAGE =
  "Your process was paused and restarted (an update of the agent host). Run `git status`, check the current branch and `git log`, " +
  "then continue the approved plan from where it stopped. Do not redo work that is already committed.";

export type HostSessionState = "starting" | "running" | "idle" | "paused" | "exited";
export const LIVE_STATES: readonly HostSessionState[] = ["starting", "running", "idle"];

export function isLiveState(state: string | undefined | null): boolean {
  return state === "starting" || state === "running" || state === "idle";
}

/** In `HostInfo.features`: the host passes a session's model and effort to the CLI. An older host would drop them unseen. */
export const HOST_FEATURE_MODEL = "model";

export type PauseReason = "drain" | "manual";

/** How the Claude CLI is started. Credentials are not part of it: they travel in `env` and are never persisted. */
export interface HostSpawnOptions {
  maxTurns?: number;
  permissionMode?: "auto" | "manual";
  allowedTools?: string[];
  disallowedTools?: string[];
  systemPrompt?: string;
  resumeSessionId?: string;
  claudeBinary?: string;
  /** `claude --model` and `claude --effort`. Only a host that lists `HOST_FEATURE_MODEL` passes them on. */
  model?: string;
  effort?: PlaybookEffort;
}

export interface HostSessionInfo {
  runtimeSessionId: string;
  appSessionId: string;
  projectId: string;
  cwd: string;
  snapshotDir: string;
  state: HostSessionState;
  claudeSessionId?: string;
  /** Cumulative cost over every process of this conversation. */
  costUsd: number;
  /** Offset the next event will get (= number of events recorded). */
  nextOffset: number;
  startedAt: string;
  updatedAt: string;
  pausedAt?: string;
  pauseReason?: PauseReason;
  exitCode?: number | null;
  exitReason?: string;
}

export interface HostInfo {
  protocol: number;
  hostVersion: string;
  bootId: string;
  pid: number;
  startedAt: string;
  uptimeSec: number;
  draining: boolean;
  /** What this host can do beyond the first protocol version. Absent on hosts from before this list. */
  features?: string[];
  sessions: { starting: number; running: number; idle: number; paused: number; exited: number };
}

/** A conversation's private temp folder, by ids only: paths never leave the host. */
export interface HostTempFolder {
  runtimeSessionId: string;
  appSessionId: string;
  projectId: string;
}

export type HostErrorCode =
  | "protocol_mismatch"
  | "malformed_frame"
  | "unknown_op"
  | "invalid_request"
  | "not_found"
  | "already_running"
  | "not_running"
  | "not_paused"
  | "draining"
  | "spawn_failed"
  | "no_conversation"
  | "execution_prompt_refused"
  | "pause_failed"
  | "internal";

export type HostRequest =
  | { op: "hello"; client?: string }
  | {
      op: "start";
      runtimeSessionId: string;
      appSessionId: string;
      projectId: string;
      cwd: string;
      /** Where the conversation's logs live (under the data root's runtime-sessions folder). */
      snapshotDir: string;
      options?: HostSpawnOptions;
      /** "execution" is the first message of a new conversation, "continuation" goes into an existing one. */
      messageKind?: "execution" | "continuation";
      message?: string;
      env?: Record<string, string>;
    }
  | { op: "send"; runtimeSessionId: string; text: string }
  | { op: "permission"; runtimeSessionId: string; toolUseId: string; granted: boolean; message?: string }
  | { op: "interrupt"; runtimeSessionId: string }
  | { op: "stop"; runtimeSessionId: string }
  | { op: "pause"; runtimeSessionId: string; timeoutMs?: number; reason?: PauseReason }
  | { op: "resume"; runtimeSessionId: string; env?: Record<string, string>; message?: string }
  | { op: "status"; runtimeSessionId?: string }
  | { op: "subscribe"; runtimeSessionId: string; fromOffset?: number }
  | { op: "unsubscribe"; subscriptionId: string }
  | { op: "drain"; timeoutMs?: number }
  | { op: "undrain" }
  | { op: "remove_temp"; runtimeSessionId: string; projectId: string };

export type HostOp = HostRequest["op"];
export const HOST_OPS: readonly HostOp[] = [
  "hello",
  "start",
  "send",
  "permission",
  "interrupt",
  "stop",
  "pause",
  "resume",
  "status",
  "subscribe",
  "unsubscribe",
  "drain",
  "undrain",
  "remove_temp"
];

export type RequestFrame = { v: number; id: string } & HostRequest;
export type ResponseFrame =
  | { v: number; id: string; ok: true; result: unknown }
  | { v: number; id: string; ok: false; error: { code: HostErrorCode; message: string; hostProtocol?: number } };
export type PushFrame =
  | { v: number; id: string; push: "event"; offset: number; at: string; event: ClaudeEvent }
  | { v: number; id: string; push: "state"; state: HostSessionInfo }
  | { v: number; id: string; push: "end"; reason: string };
export type Frame = RequestFrame | ResponseFrame | PushFrame;

export type DecodeResult<T extends Frame = Frame> =
  | { ok: true; frame: T }
  | { ok: false; code: "malformed_frame" | "protocol_mismatch"; message: string; version?: number; id?: string };

export function encodeFrame(frame: Frame): string {
  const line = JSON.stringify(frame);
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
    throw new Error(`Frame is larger than the ${MAX_FRAME_BYTES} byte limit.`);
  }
  return `${line}\n`;
}

export function buildRequest(id: string, request: HostRequest): string {
  return encodeFrame({ v: PROTOCOL_VERSION, id, ...request } as RequestFrame);
}

export function buildOk(id: string, result: unknown): string {
  return encodeFrame({ v: PROTOCOL_VERSION, id, ok: true, result });
}

export function buildError(id: string, code: HostErrorCode, message: string): string {
  return encodeFrame({ v: PROTOCOL_VERSION, id, ok: false, error: { code, message, hostProtocol: PROTOCOL_VERSION } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Parses one line. Never throws: malformed input and foreign versions come back as a typed failure. */
export function decodeFrame(line: string): DecodeResult {
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
    return { ok: false, code: "malformed_frame", message: "Frame is too large." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, code: "malformed_frame", message: "Frame is not valid JSON." };
  }
  if (!isRecord(parsed)) {
    return { ok: false, code: "malformed_frame", message: "Frame must be a JSON object." };
  }
  const id = typeof parsed.id === "string" ? parsed.id : undefined;
  if (typeof parsed.v !== "number" || !Number.isInteger(parsed.v)) {
    return { ok: false, code: "malformed_frame", message: "Frame has no integer protocol version.", id };
  }
  if (parsed.v !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: "protocol_mismatch",
      message: `Frame speaks protocol ${parsed.v}, this side speaks ${PROTOCOL_VERSION}.`,
      version: parsed.v,
      id
    };
  }
  if (!id) {
    return { ok: false, code: "malformed_frame", message: "Frame has no id." };
  }
  if (typeof parsed.op === "string") {
    if (!(HOST_OPS as readonly string[]).includes(parsed.op)) {
      return { ok: false, code: "malformed_frame", message: `Unknown op "${parsed.op}".`, id };
    }
    return { ok: true, frame: parsed as unknown as RequestFrame };
  }
  if (typeof parsed.ok === "boolean") {
    return { ok: true, frame: parsed as unknown as ResponseFrame };
  }
  if (typeof parsed.push === "string") {
    if (parsed.push !== "event" && parsed.push !== "state" && parsed.push !== "end") {
      return { ok: false, code: "malformed_frame", message: `Unknown push "${parsed.push}".`, id };
    }
    return { ok: true, frame: parsed as unknown as PushFrame };
  }
  return { ok: false, code: "malformed_frame", message: "Frame is neither a request, a response nor a push.", id };
}

/**
 * Splits a byte stream into lines. Handles frames split over several chunks and several frames in one chunk; a line
 * that grows past the size limit is dropped (reported once) instead of buffered without bound.
 */
export class FrameSplitter {
  private buffer = "";
  private overflowing = false;

  private readonly maxBytes: number;

  constructor(maxBytes: number = MAX_FRAME_BYTES) {
    this.maxBytes = maxBytes;
  }

  /** Returns the complete lines in `chunk`; `oversized` counts lines discarded for being too long. */
  push(chunk: string): { lines: string[]; oversized: number } {
    const lines: string[] = [];
    let oversized = 0;
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) {
        break;
      }
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (this.overflowing) {
        // The tail of a line we already gave up on.
        this.overflowing = false;
        continue;
      }
      if (Buffer.byteLength(line) > this.maxBytes) {
        oversized += 1;
        continue;
      }
      if (line.trim()) {
        lines.push(line);
      }
    }
    if (!this.overflowing && Buffer.byteLength(this.buffer) > this.maxBytes) {
      oversized += 1;
      this.overflowing = true;
      this.buffer = "";
    } else if (this.overflowing) {
      this.buffer = "";
    }
    return { lines, oversized };
  }
}
