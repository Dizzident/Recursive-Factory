import { createHash, randomUUID } from "node:crypto";
import type { IPty } from "node-pty";
import { spawn } from "node-pty";
import {
  extractClaudeOAuthTokens,
  redactClaudeOAuthTokens,
  sanitizeClaudeTerminalDebugText,
  writeProjectClaudeOAuthToken
} from "@/lib/claude/oauth-token-store";
import { isolatedEnv, makePrivateHome, withoutLogins } from "@/lib/claude/one-shot-isolation";
import type { PrivateHome } from "@/lib/claude/one-shot-isolation";
import { recordProjectLogin } from "@/lib/claude/one-shot-login";
import { getLogger, serializeError } from "@/lib/logging/logger";

const logger = getLogger("claude.auth-terminal");

export type AuthTerminalSessionStatus = "active" | "ended" | "expired" | "error";

export interface AuthTerminalSession {
  terminalSessionId: string;
  userId: string;
  projectId: string;
  pid: number;
  startedAt: string;
  lastActivityAt: string;
  status: AuthTerminalSessionStatus;
}

export interface AuthTerminalEventOutput {
  type: "output";
  data: string;
}

export interface AuthTerminalEventExit {
  type: "exit";
  exitCode: number | null;
  signal?: number;
}

export interface AuthTerminalEventStatus {
  type: "status";
  status: AuthTerminalSessionStatus;
  message?: string;
}

export type AuthTerminalEvent = AuthTerminalEventOutput | AuthTerminalEventExit | AuthTerminalEventStatus;

type AuthTerminalDebugEventType = "spawn" | "output" | "input" | "resize" | "exit" | "status";

export interface AuthTerminalDebugEvent {
  at: string;
  type: AuthTerminalDebugEventType;
  detail: string;
}

export interface AuthTerminalDebugState {
  session: AuthTerminalSession;
  outputTail: string[];
  history: AuthTerminalDebugEvent[];
  metrics: AuthTerminalDebugMetrics;
  source: "active" | "snapshot";
}

export interface AuthTerminalDebugMetrics {
  outputEvents: number;
  inputEvents: number;
  statusEvents: number;
  exitEvents: number;
  lastOutputAt?: string;
  lastInputAt?: string;
  msSinceLastOutput?: number;
  msSinceLastInput?: number;
  inputsSinceLastOutput: number;
}

interface AuthTerminalSessionRecord {
  session: AuthTerminalSession;
  terminal: IPty;
  outputBuffer: string[];
  history: AuthTerminalDebugEvent[];
  listeners: Set<(event: AuthTerminalEvent) => void>;
  projectHomeDir: string;
  /** The command ran away from what agents can write, so the token it prints is recorded as saved by the app. */
  isolated: boolean;
  uid: number;
  gid: number;
  oauthCaptureBuffer: string;
  lastCapturedTokenHash?: string;
}

interface AuthTerminalSessionSnapshot {
  session: AuthTerminalSession;
  outputBuffer: string[];
  history: AuthTerminalDebugEvent[];
  capturedAt: string;
}

interface CreateAuthTerminalSessionInput {
  userId: string;
  projectId: string;
  uid: number;
  gid: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
  forceNew?: boolean;
  cols?: number;
  rows?: number;
}

function resolveAuthCommandArgs(): string[] {
  const configured = process.env.RF_CLAUDE_LOGIN_COMMAND?.trim();
  if (configured) {
    const parsed = configured.split(/\s+/).filter(Boolean);
    if (parsed.length > 0) {
      return parsed;
    }
  }

  // Claude 2.1.x prints a browser URL for `auth login` but does not provide a
  // working stdin code prompt in this path. `setup-token` includes manual
  // `code#state` entry support inside PTY and works for headless/container use.
  return ["setup-token"];
}

const MAX_OUTPUT_BUFFER_SIZE = Number(process.env.RF_AUTH_TERMINAL_MAX_BUFFER_LINES || "400");
const MAX_HISTORY_SIZE = Number(process.env.RF_AUTH_TERMINAL_MAX_HISTORY_EVENTS || "250");
const SESSION_IDLE_TTL_MS = Number(process.env.RF_AUTH_TERMINAL_IDLE_TTL_MS || `${1000 * 60 * 60}`);
const SNAPSHOT_RETENTION_MS = Number(process.env.RF_AUTH_TERMINAL_SNAPSHOT_RETENTION_MS || `${1000 * 60 * 30}`);

// Shared through globalThis: project cleanup runs from another server bundle and must see the open terminals.
const globalTerminals = globalThis as typeof globalThis & { __rfAuthTerminals?: Map<string, AuthTerminalSessionRecord> };
const sessionsById = (globalTerminals.__rfAuthTerminals ??= new Map<string, AuthTerminalSessionRecord>());
const sessionByUserProject = new Map<string, string>();
const snapshotsById = new Map<string, AuthTerminalSessionSnapshot>();
const recentSessionByUserProject = new Map<string, string>();

function nowIso(): string {
  return new Date().toISOString();
}

function userProjectKey(userId: string, projectId: string): string {
  return `${userId}:${projectId}`;
}

function appendOutput(record: AuthTerminalSessionRecord, chunk: string): void {
  if (!chunk) {
    return;
  }
  record.outputBuffer.push(chunk);
  if (record.outputBuffer.length > MAX_OUTPUT_BUFFER_SIZE) {
    record.outputBuffer.splice(0, record.outputBuffer.length - MAX_OUTPUT_BUFFER_SIZE);
  }
}

function summarizeChunk(chunk: string, maxLength = 180): string {
  const collapsed = redactClaudeOAuthTokens(chunk).replace(/\r/g, "\\r").replace(/\n/g, "\\n");
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLength)}...`;
}

function summarizeInputChunk(chunk: string): string {
  const bytes = Buffer.byteLength(chunk, "utf8");
  const onlyControl = /^[\r\n\t]+$/.test(chunk);
  if (onlyControl) {
    return summarizeChunk(chunk, 20);
  }
  if (bytes <= 1 && chunk.length <= 1) {
    return "[single_char_redacted]";
  }
  return `[redacted:${bytes}b]`;
}

function appendHistory(record: AuthTerminalSessionRecord, type: AuthTerminalDebugEventType, detail: string): void {
  record.history.push({
    at: nowIso(),
    type,
    detail
  });
  if (record.history.length > MAX_HISTORY_SIZE) {
    record.history.splice(0, record.history.length - MAX_HISTORY_SIZE);
  }
}

function captureOAuthToken(record: AuthTerminalSessionRecord, chunk: string): void {
  if (!chunk) {
    return;
  }

  record.oauthCaptureBuffer = `${record.oauthCaptureBuffer}${chunk}`;
  if (record.oauthCaptureBuffer.length > 16000) {
    record.oauthCaptureBuffer = record.oauthCaptureBuffer.slice(-16000);
  }

  const tokens = extractClaudeOAuthTokens(record.oauthCaptureBuffer);
  if (tokens.length === 0) {
    return;
  }

  const token = tokens[tokens.length - 1];
  if (!token) {
    return;
  }

  const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 12);
  if (record.lastCapturedTokenHash === tokenHash) {
    return;
  }

  // Also remembered when the write fails: it would otherwise be tried again for every later chunk of output.
  record.lastCapturedTokenHash = tokenHash;
  try {
    writeProjectClaudeOAuthToken({
      homeDir: record.projectHomeDir,
      token,
      uid: record.uid,
      gid: record.gid
    });
    if (record.isolated) recordProjectLogin(record.session.projectId, token);
  } catch (error) {
    // This runs in the terminal's output handler: a throw here would stop the app.
    logger.error("could not store the captured Claude login", {
      userId: record.session.userId,
      projectId: record.session.projectId,
      error: serializeError(error)
    });
    appendHistory(record, "status", "oauth_token.store_failed");
    broadcast(record, {
      type: "status",
      status: record.session.status,
      message: "Claude printed a token, but it could not be stored for this project user."
    });
    return;
  }
  appendHistory(record, "status", `oauth_token.captured hash=${tokenHash}`);
  broadcast(record, {
    type: "status",
    status: record.session.status,
    message: "Claude OAuth token captured for this project user."
  });
}

function touch(record: AuthTerminalSessionRecord): void {
  record.session.lastActivityAt = nowIso();
}

function markSessionEnded(record: AuthTerminalSessionRecord, status: AuthTerminalSessionStatus): void {
  record.session.status = status;
  touch(record);
}

function broadcast(record: AuthTerminalSessionRecord, event: AuthTerminalEvent): void {
  for (const listener of record.listeners) {
    listener(event);
  }
}

function cleanupSession(record: AuthTerminalSessionRecord): void {
  const key = userProjectKey(record.session.userId, record.session.projectId);
  snapshotsById.set(record.session.terminalSessionId, {
    session: { ...record.session },
    outputBuffer: [...record.outputBuffer],
    history: [...record.history],
    capturedAt: nowIso()
  });
  recentSessionByUserProject.set(key, record.session.terminalSessionId);
  sessionsById.delete(record.session.terminalSessionId);
  sessionByUserProject.delete(key);
  record.listeners.clear();
}

function expireSession(record: AuthTerminalSessionRecord): void {
  if (record.session.status === "active") {
    try {
      record.terminal.kill("SIGTERM");
    } catch {
      // no-op: process may already have exited.
    }
  }
  markSessionEnded(record, "expired");
  broadcast(record, { type: "status", status: "expired", message: "Terminal session expired." });
  cleanupSession(record);
}

function pruneExpiredSessions(): void {
  const now = Date.now();
  for (const record of sessionsById.values()) {
    const lastActivity = Date.parse(record.session.lastActivityAt);
    if (!Number.isFinite(lastActivity)) {
      expireSession(record);
      continue;
    }
    if (now - lastActivity > SESSION_IDLE_TTL_MS) {
      expireSession(record);
    }
  }

  for (const [snapshotId, snapshot] of snapshotsById.entries()) {
    const capturedAt = Date.parse(snapshot.capturedAt);
    if (!Number.isFinite(capturedAt)) {
      snapshotsById.delete(snapshotId);
      continue;
    }
    if (now - capturedAt > SNAPSHOT_RETENTION_MS) {
      snapshotsById.delete(snapshotId);
    }
  }
}

function ensureOwnership(record: AuthTerminalSessionRecord | undefined, userId: string, projectId: string): AuthTerminalSessionRecord | undefined {
  if (!record) {
    return undefined;
  }
  if (record.session.userId !== userId || record.session.projectId !== projectId) {
    return undefined;
  }
  return record;
}

function summarizeHistoryMetrics(history: AuthTerminalDebugEvent[]): AuthTerminalDebugMetrics {
  const metrics: AuthTerminalDebugMetrics = {
    outputEvents: 0,
    inputEvents: 0,
    statusEvents: 0,
    exitEvents: 0,
    inputsSinceLastOutput: 0
  };

  for (const event of history) {
    if (event.type === "output") {
      metrics.outputEvents += 1;
      metrics.lastOutputAt = event.at;
      metrics.inputsSinceLastOutput = 0;
      continue;
    }
    if (event.type === "input") {
      metrics.inputEvents += 1;
      metrics.lastInputAt = event.at;
      metrics.inputsSinceLastOutput += 1;
      continue;
    }
    if (event.type === "status") {
      metrics.statusEvents += 1;
      continue;
    }
    if (event.type === "exit") {
      metrics.exitEvents += 1;
    }
  }

  const nowMs = Date.now();
  if (metrics.lastOutputAt) {
    const lastOutputMs = Date.parse(metrics.lastOutputAt);
    if (Number.isFinite(lastOutputMs)) {
      metrics.msSinceLastOutput = Math.max(0, nowMs - lastOutputMs);
    }
  }
  if (metrics.lastInputAt) {
    const lastInputMs = Date.parse(metrics.lastInputAt);
    if (Number.isFinite(lastInputMs)) {
      metrics.msSinceLastInput = Math.max(0, nowMs - lastInputMs);
    }
  }

  return metrics;
}

function removeHome(home: PrivateHome | undefined, projectId: string): void {
  home?.remove().catch((error: unknown) => logger.warn("the private folder of a Claude login was not removed", { projectId, error: serializeError(error) }));
}

export function createOrReuseAuthTerminalSession(input: CreateAuthTerminalSessionInput): {
  session: AuthTerminalSession;
  recovered: boolean;
} {
  pruneExpiredSessions();

  const key = userProjectKey(input.userId, input.projectId);
  const existingId = sessionByUserProject.get(key);
  if (existingId) {
    const existing = sessionsById.get(existingId);
    if (existing && existing.session.status === "active" && !input.forceNew) {
      touch(existing);
      return {
        session: existing.session,
        recovered: true
      };
    }
    if (existing && existing.session.status === "active" && input.forceNew) {
      try {
        existing.terminal.kill("SIGTERM");
      } catch {
        // no-op
      }
      markSessionEnded(existing, "ended");
      appendHistory(existing, "status", "session.force_new requested");
      cleanupSession(existing);
    }
  }

  const terminalSessionId = randomUUID();
  const startedAt = nowIso();
  const commandArgs = resolveAuthCommandArgs();
  // Signing in needs no login. `setup-token` prints its token and the app stores it, so it runs in a private home, where
  // no settings or hooks of the project apply. Another configured command may store the login in its home itself, so it
  // keeps the project's, and what it prints is not recorded (lib/claude/one-shot-login.ts).
  const env = withoutLogins(input.env);
  const home = commandArgs[0] === "setup-token" ? makePrivateHome(input) : undefined;
  let terminal: IPty;
  try {
    terminal = spawn("claude", commandArgs, {
      name: "xterm-256color",
      cols: Math.max(20, Math.floor(input.cols || 120)),
      rows: Math.max(8, Math.floor(input.rows || 32)),
      cwd: home?.dir ?? input.cwd,
      env: home ? isolatedEnv(env, home.dir) : env,
      uid: input.uid,
      gid: input.gid
    });
  } catch (error) {
    removeHome(home, input.projectId);
    throw error;
  }
  const session: AuthTerminalSession = {
    terminalSessionId,
    userId: input.userId,
    projectId: input.projectId,
    pid: terminal.pid,
    startedAt,
    lastActivityAt: startedAt,
    status: "active"
  };
  const record: AuthTerminalSessionRecord = {
    session,
    terminal,
    outputBuffer: [],
    history: [],
    listeners: new Set(),
    projectHomeDir: input.env.HOME || "",
    isolated: Boolean(home),
    uid: input.uid,
    gid: input.gid,
    oauthCaptureBuffer: ""
  };
  appendHistory(record, "spawn", `claude ${commandArgs.join(" ")} (pid=${terminal.pid})`);

  terminal.onData((chunk) => {
    touch(record);
    appendOutput(record, chunk);
    captureOAuthToken(record, chunk);
    appendHistory(record, "output", `bytes=${Buffer.byteLength(chunk, "utf8")} preview="${summarizeChunk(chunk)}"`);
    broadcast(record, {
      type: "output",
      data: chunk
    });
  });

  terminal.onExit((event) => {
    removeHome(home, input.projectId);
    markSessionEnded(record, "ended");
    appendHistory(record, "exit", `exitCode=${String(event.exitCode ?? null)} signal=${String(event.signal ?? "")}`);
    broadcast(record, {
      type: "exit",
      exitCode: event.exitCode ?? null,
      signal: event.signal
    });
    cleanupSession(record);
  });

  sessionsById.set(terminalSessionId, record);
  sessionByUserProject.set(key, terminalSessionId);
  return {
    session,
    recovered: false
  };
}

export function getAuthTerminalSession(input: { terminalSessionId: string; userId: string; projectId: string }): AuthTerminalSession | undefined {
  pruneExpiredSessions();
  const record = ensureOwnership(sessionsById.get(input.terminalSessionId), input.userId, input.projectId);
  if (!record) {
    return undefined;
  }
  touch(record);
  return record.session;
}

export function writeAuthTerminalInput(input: { terminalSessionId: string; userId: string; projectId: string; data: string }): boolean {
  pruneExpiredSessions();
  const record = ensureOwnership(sessionsById.get(input.terminalSessionId), input.userId, input.projectId);
  if (!record || record.session.status !== "active") {
    return false;
  }

  touch(record);
  appendHistory(
    record,
    "input",
    `bytes=${Buffer.byteLength(input.data, "utf8")} preview="${summarizeInputChunk(input.data)}"`
  );
  record.terminal.write(input.data);
  return true;
}

export function resizeAuthTerminal(input: { terminalSessionId: string; userId: string; projectId: string; cols: number; rows: number }): boolean {
  pruneExpiredSessions();
  const record = ensureOwnership(sessionsById.get(input.terminalSessionId), input.userId, input.projectId);
  if (!record || record.session.status !== "active") {
    return false;
  }

  touch(record);
  record.terminal.resize(Math.max(20, Math.floor(input.cols)), Math.max(8, Math.floor(input.rows)));
  appendHistory(record, "resize", `cols=${Math.max(20, Math.floor(input.cols))} rows=${Math.max(8, Math.floor(input.rows))}`);
  return true;
}

export function endAuthTerminalSession(input: { terminalSessionId: string; userId: string; projectId: string }): boolean {
  pruneExpiredSessions();
  const record = ensureOwnership(sessionsById.get(input.terminalSessionId), input.userId, input.projectId);
  if (!record) {
    return false;
  }

  try {
    record.terminal.kill("SIGTERM");
  } catch {
    // no-op
  }
  markSessionEnded(record, "ended");
  appendHistory(record, "status", "session.end requested by client");
  broadcast(record, {
    type: "status",
    status: "ended",
    message: "Terminal session closed."
  });
  cleanupSession(record);
  return true;
}

/**
 * Ends every Claude login terminal of a project, whoever opened it, and waits for the processes to exit. For project
 * deletion only. Throws when one is still running after the wait.
 */
export async function endAuthTerminalSessionsForProject(projectId: string, waitMs = 5_000): Promise<number> {
  const records = [...sessionsById.values()].filter((record) => record.session.projectId === projectId && record.session.status === "active");
  await Promise.all(
    records.map(
      (record) =>
        new Promise<void>((done, fail) => {
          const timer = setTimeout(() => fail(new Error("A Claude login terminal of the project did not exit.")), waitMs);
          record.terminal.onExit(() => {
            clearTimeout(timer);
            done();
          });
          record.terminal.kill("SIGKILL");
        })
    )
  );
  return records.length;
}

export function subscribeToAuthTerminal(
  input: { terminalSessionId: string; userId: string; projectId: string },
  listener: (event: AuthTerminalEvent) => void
): { replay: string[]; unsubscribe: () => void } | undefined {
  pruneExpiredSessions();
  const record = ensureOwnership(sessionsById.get(input.terminalSessionId), input.userId, input.projectId);
  if (!record) {
    return undefined;
  }

  touch(record);
  record.listeners.add(listener);
  return {
    replay: [...record.outputBuffer],
    unsubscribe: () => {
      record.listeners.delete(listener);
    }
  };
}

export function getAuthTerminalDebugState(input: { terminalSessionId: string; userId: string; projectId: string }): AuthTerminalDebugState | undefined {
  pruneExpiredSessions();
  const activeRecord = ensureOwnership(sessionsById.get(input.terminalSessionId), input.userId, input.projectId);
  if (activeRecord) {
    const history = [...activeRecord.history];
    return {
      session: { ...activeRecord.session },
      outputTail: activeRecord.outputBuffer.map((chunk) => sanitizeClaudeTerminalDebugText(chunk)),
      history,
      metrics: summarizeHistoryMetrics(history),
      source: "active"
    };
  }

  const snapshot = snapshotsById.get(input.terminalSessionId);
  if (!snapshot) {
    return undefined;
  }
  if (snapshot.session.userId !== input.userId || snapshot.session.projectId !== input.projectId) {
    return undefined;
  }

  const history = [...snapshot.history];
  return {
    session: { ...snapshot.session },
    outputTail: snapshot.outputBuffer.map((chunk) => sanitizeClaudeTerminalDebugText(chunk)),
    history,
    metrics: summarizeHistoryMetrics(history),
    source: "snapshot"
  };
}

export function getMostRecentAuthTerminalSessionId(input: { userId: string; projectId: string }): string | undefined {
  pruneExpiredSessions();
  const key = userProjectKey(input.userId, input.projectId);
  return sessionByUserProject.get(key) || recentSessionByUserProject.get(key);
}

export function resetAuthTerminalStoreForTests(): void {
  for (const record of sessionsById.values()) {
    try {
      record.terminal.kill("SIGTERM");
    } catch {
      // no-op
    }
  }
  sessionsById.clear();
  sessionByUserProject.clear();
  snapshotsById.clear();
  recentSessionByUserProject.clear();
}
