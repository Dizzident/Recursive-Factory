import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { ClaudeSessionManager } from "@/lib/claude/claude-session";
import type { ClaudeEvent } from "@/lib/claude/types";
import { countEventLines, parseEventLine, readEventLines } from "@/lib/claude/event-log-index";
import type { EventLogContext } from "@/lib/claude/event-log-index";
import { appendRuntimeEvent, appendRuntimeStdin, appendRuntimeStdout, ensureRuntimeSnapshotDir } from "@/lib/claude/runtime-session-log";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import { resolveSourceCodeRoot } from "@/lib/runtime-paths";
import { checkSocketPermissions, lockSocketFile, prepareSocketDir } from "@/lib/agent-host/socket-security";
import {
  CONTINUATION_MESSAGE,
  FrameSplitter,
  PROTOCOL_VERSION,
  buildError,
  buildOk,
  decodeFrame,
  encodeFrame,
  isLiveState,
  HOST_FEATURE_MODEL
} from "@/lib/agent-host/protocol";
import {
  REMOVAL_RETRY_MS,
  createTempFolder,
  isOwnTempFolder,
  newTempName,
  prepareTempRoot,
  removeTempFolder,
  safeTempError
} from "@/lib/agent-host/temp-folders";
import type { TempRecord } from "@/lib/agent-host/temp-folders";
import type {
  HostErrorCode,
  HostInfo,
  HostRequest,
  HostSessionInfo,
  HostSessionState,
  HostSpawnOptions,
  HostTempFolder,
  PauseReason,
  PushFrame,
  RequestFrame
} from "@/lib/agent-host/protocol";

const logger = getLogger("agent-host");

type SpawnImpl = ConstructorParameters<typeof ClaudeSessionManager>[2];

export interface AgentHostOptions {
  socketPath: string;
  statePath: string;
  hostVersion: string;
  /** Owner the socket and its folder must have (0 in production, the test's own uid in tests). */
  ownerUid?: number;
  /** Conversations may only work inside these folders (default: the source code root). */
  allowedCwdRoots?: string[];
  /** Conversation logs must live inside this folder (default: derived from the state path's data root). */
  snapshotRoot?: string;
  /** Wait for the end of the current turn this long before interrupting it. */
  pauseTimeoutMs?: number;
  /** After an interrupt, wait this long for the turn to end before stopping the process anyway. */
  interruptGraceMs?: number;
  spawnImpl?: SpawnImpl;
  /** Builds a conversation's environment; the default is `withProjectEnv` (no app secrets, no RF_*). */
  buildEnv?: (projectId: string, env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  resolveIdentity?: (projectId: string) => { uid: number; gid: number };
  /** Folder of the conversations' private temp folders. Unset: none are made and TMPDIR is not set. */
  tempRoot?: string;
  /** Removes one temp folder (tests). */
  removeTemp?: typeof removeTempFolder;
  /** Clock for the wait after a failed removal (tests). */
  now?: () => number;
}

interface PersistedSession {
  info: HostSessionInfo;
  options: HostSpawnOptions;
  /** Cost of the conversation's earlier processes (the CLI reports a total per process). */
  costBase: number;
}

interface PersistedState {
  version: 1;
  bootId: string;
  savedAt: string;
  sessions: Record<string, PersistedSession>;
  /** Temp folders this host made and has not removed yet, by folder name. */
  tempFolders?: Record<string, TempRecord>;
}

interface LiveSession extends PersistedSession {
  manager?: ClaudeSessionManager;
  emitter: EventEmitter;
  /** Set while a requested stop/pause is under way, so the process exit is not taken for a crash. */
  stopping: boolean;
  pausing?: Promise<HostSessionInfo>;
  subscribers: Map<string, { socket: Socket; subscriptionId: string }>;
}

type SubscribeFrame = { v: number; id: string } & Extract<HostRequest, { op: "subscribe" }>;

class HostError extends Error {
  readonly code: HostErrorCode;
  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const DEFAULT_PAUSE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_INTERRUPT_GRACE_MS = 15 * 1000;
/** A subscriber that lets this much output pile up is cut off (it can resubscribe from its last offset). */
const MAX_SUBSCRIBER_BACKLOG_BYTES = 64 * 1024 * 1024;
/** Events read and sent at a time while replaying a conversation's log. */
const REPLAY_PAGE_EVENTS = 500;
const VERBOSE_FREE_OPS = new Set(["hello", "status"]);

function nowIso(): string {
  return new Date().toISOString();
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function logContext(info: { appSessionId: string; runtimeSessionId: string }): EventLogContext {
  return { sessionId: info.appSessionId, runtimeSessionId: info.runtimeSessionId };
}

/** Resolves once the socket takes more output (or closed); otherwise just lets other work run first. */
function nextTurn(socket: Socket): Promise<void> {
  if (!socket.writableNeedDrain) {
    return new Promise((resolveTurn) => setImmediate(resolveTurn));
  }
  return new Promise((resolveDrain) => {
    const done = () => {
      socket.off("drain", done);
      socket.off("close", done);
      resolveDrain();
    };
    socket.on("drain", done);
    socket.on("close", done);
  });
}

function emptyCounts(): HostInfo["sessions"] {
  return { starting: 0, running: 0, idle: 0, paused: 0, exited: 0 };
}

export class AgentHost {
  private readonly options: AgentHostOptions;
  private readonly bootId = randomUUID();
  private readonly startedAtMs = Date.now();
  private readonly sessions = new Map<string, LiveSession>();
  private readonly connections = new Set<Socket>();
  private server?: Server;
  /** Subscriptions still replaying the log (not yet following live events), by subscription id. */
  private readonly replays = new Map<string, Socket>();
  private draining = false;
  private readonly tempFolders = new Map<string, TempRecord>();
  /** Names of temp folders being removed right now. */
  private readonly removing = new Set<string>();
  private closed = false;

  constructor(options: AgentHostOptions) {
    this.options = options;
  }

  // ---- lifecycle ---------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    this.closed = false;
    this.loadState();
    const ownerUid = this.options.ownerUid ?? 0;
    prepareSocketDir({ socketPath: this.options.socketPath, expectedUid: ownerUid });
    const server = createServer((socket) => this.onConnection(socket));
    this.server = server;
    const previousUmask = process.umask(0o177);
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(this.options.socketPath, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
    } finally {
      process.umask(previousUmask);
    }
    lockSocketFile({ socketPath: this.options.socketPath, expectedUid: ownerUid });
    const problems = checkSocketPermissions({ socketPath: this.options.socketPath, expectedUid: ownerUid });
    if (problems.length) {
      await this.close();
      throw new Error(`Refusing to start: the control socket is not private. ${problems.join(" ")}`);
    }
    server.on("error", (error) => logger.error("socket server error", { error: serializeError(error) }));
    logger.info("agent host listening", {
      socketPath: this.options.socketPath,
      hostVersion: this.options.hostVersion,
      protocol: PROTOCOL_VERSION,
      bootId: this.bootId,
      sessions: this.sessions.size
    });
  }

  /** Stops listening and drops connections. Conversation processes are left alone (a restart of the host ends them with its container). */
  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.connections) {
      socket.destroy();
    }
    this.connections.clear();
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    this.saveState();
    // A removal still running writes nothing more; the next start finds its record and the app asks again.
    this.closed = true;
  }

  /** Test helper and crash simulation: kills every conversation process without any bookkeeping. */
  async killAllProcessesForTests(): Promise<void> {
    for (const session of this.sessions.values()) {
      session.stopping = true;
      await session.manager?.stop(1000);
    }
  }

  info(): HostInfo {
    const counts = emptyCounts();
    for (const session of this.sessions.values()) {
      counts[session.info.state] += 1;
    }
    return {
      protocol: PROTOCOL_VERSION,
      hostVersion: this.options.hostVersion,
      bootId: this.bootId,
      pid: process.pid,
      startedAt: new Date(this.startedAtMs).toISOString(),
      uptimeSec: Math.round((Date.now() - this.startedAtMs) / 1000),
      draining: this.draining,
      features: [HOST_FEATURE_MODEL],
      sessions: counts
    };
  }

  // ---- state file --------------------------------------------------------------------------------------------

  private loadState(): void {
    if (!existsSync(this.options.statePath)) {
      return;
    }
    let state: PersistedState | undefined;
    try {
      state = JSON.parse(readFileSync(this.options.statePath, "utf8")) as PersistedState;
    } catch (error) {
      logger.error("state file unreadable, starting without it", { statePath: this.options.statePath, error: serializeError(error) });
      return;
    }
    if (!state || state.version !== 1 || typeof state.sessions !== "object") {
      logger.error("state file has an unknown format, starting without it", { statePath: this.options.statePath });
      return;
    }
    for (const record of Object.values(state.tempFolders ?? {})) {
      this.tempFolders.set(record.name, record);
    }
    for (const [id, persisted] of Object.entries(state.sessions)) {
      const session: LiveSession = {
        info: persisted.info,
        options: persisted.options ?? {},
        costBase: persisted.costBase ?? 0,
        emitter: new EventEmitter(),
        stopping: false,
        subscribers: new Map()
      };
      session.emitter.setMaxListeners(0);
      // The event log is the truth for offsets; the state file may be a few events behind after a crash.
      session.info.nextOffset = countEventLines(session.info.snapshotDir, logContext(session.info));
      if (isLiveState(session.info.state)) {
        // The previous host's processes died with it. The conversation can still be resumed by its Claude session id.
        session.info.state = "exited";
        session.info.exitReason = "host_restarted";
        session.info.updatedAt = nowIso();
        this.appendEvent(session, { type: "notice", code: "host_restarted", message: "The agent host restarted; this conversation's process was lost and can be resumed." });
      }
      this.sessions.set(id, session);
    }
    this.saveState();
    logger.info("state loaded", {
      sessions: this.sessions.size,
      paused: Array.from(this.sessions.values()).filter((session) => session.info.state === "paused").length
    });
  }

  private saveState(): boolean {
    const state: PersistedState = { version: 1, bootId: this.bootId, savedAt: nowIso(), sessions: {} };
    for (const [id, session] of this.sessions) {
      state.sessions[id] = { info: session.info, options: session.options, costBase: session.costBase };
    }
    if (this.tempFolders.size) {
      state.tempFolders = Object.fromEntries(this.tempFolders);
    }
    try {
      mkdirSync(dirname(this.options.statePath), { recursive: true, mode: 0o700 });
      const tempPath = `${this.options.statePath}.${process.pid}.tmp`;
      writeFileSync(tempPath, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
      chmodSync(tempPath, 0o600);
      renameSync(tempPath, this.options.statePath);
      return true;
    } catch (error) {
      logger.error("could not save state", { statePath: this.options.statePath, error: serializeError(error) });
      return false;
    }
  }

  private readEvents(session: LiveSession, fromOffset: number, limit: number): Array<{ offset: number; at: string; event: ClaudeEvent }> {
    const context = logContext(session.info);
    return readEventLines(session.info.snapshotDir, fromOffset, limit, context).map((line, index) => {
      const offset = fromOffset + index;
      // An unreadable line (a torn write) keeps its offset but carries nothing.
      const parsed = parseEventLine(line, offset, context) ?? { at: nowIso(), event: { type: "notice", code: "interrupted", message: "A log line was unreadable." } as const };
      return { offset, at: parsed.at, event: parsed.event };
    });
  }

  // ---- events and state --------------------------------------------------------------------------------------

  private setState(session: LiveSession, state: HostSessionState, patch: Partial<HostSessionInfo> = {}): void {
    session.info = { ...session.info, ...patch, state, updatedAt: nowIso() };
    session.emitter.emit("state", session.info);
    this.broadcast(session, { push: "state", state: session.info });
    this.saveState();
  }

  /** Records an event (log first, then subscribers) and returns its offset. */
  private appendEvent(session: LiveSession, event: ClaudeEvent): number {
    const at = nowIso();
    const offset = session.info.nextOffset;
    appendRuntimeEvent(session.info.snapshotDir, event, logContext(session.info), at);
    session.info.nextOffset = offset + 1;
    this.broadcast(session, { push: "event", offset, at, event });
    return offset;
  }

  private broadcast(session: LiveSession, push: { push: "event"; offset: number; at: string; event: ClaudeEvent } | { push: "state"; state: HostSessionInfo }): void {
    for (const [key, subscriber] of session.subscribers) {
      if (subscriber.socket.destroyed) {
        session.subscribers.delete(key);
        continue;
      }
      if (subscriber.socket.writableLength > MAX_SUBSCRIBER_BACKLOG_BYTES) {
        logger.warn("subscriber too slow, disconnecting", { runtimeSessionId: session.info.runtimeSessionId });
        subscriber.socket.destroy();
        session.subscribers.delete(key);
        continue;
      }
      try {
        subscriber.socket.write(encodeFrame({ v: PROTOCOL_VERSION, id: subscriber.subscriptionId, ...push } as PushFrame));
      } catch (error) {
        logger.warn("could not push to a subscriber", { error: serializeError(error) });
      }
    }
  }

  private onManagerEvent(session: LiveSession, event: ClaudeEvent): void {
    if (event.type === "heartbeat") {
      return;
    }
    if (event.type === "exit") {
      // Handled by onManagerExit (it knows whether the stop was requested).
      return;
    }
    let patch: Partial<HostSessionInfo> = {};
    let state: HostSessionState = session.info.state;
    switch (event.type) {
      case "init":
        if (event.claudeSessionId) {
          patch = { claudeSessionId: event.claudeSessionId };
        }
        if (event.raw && state === "starting") {
          state = "running";
        }
        break;
      case "assistant_text":
      case "tool_use":
      case "tool_result":
      case "permission_request":
        state = "running";
        break;
      case "result": {
        const cumulative = session.costBase + (typeof event.totalCostUsd === "number" ? event.totalCostUsd : 0);
        if (typeof event.totalCostUsd === "number") {
          // The CLI reports a total per process; the app's cost ledger wants the whole conversation.
          event = { ...event, totalCostUsd: cumulative };
          patch = { costUsd: cumulative };
        }
        const claudeSessionId = event.claudeSessionId || session.manager?.getClaudeSessionId();
        if (claudeSessionId) {
          patch = { ...patch, claudeSessionId };
        }
        state = "idle";
        break;
      }
      default:
        break;
    }
    this.appendEvent(session, event);
    if (state !== session.info.state || Object.keys(patch).length) {
      this.setState(session, state, patch);
    }
  }

  private onManagerExit(session: LiveSession, manager: ClaudeSessionManager, code: number | null, signal: NodeJS.Signals | null): void {
    if (session.manager !== manager) {
      return;
    }
    session.manager = undefined;
    if (session.stopping) {
      return;
    }
    // Not requested: the process ended by itself (finished, crashed, killed from outside).
    session.costBase = session.info.costUsd;
    this.appendEvent(session, { type: "exit", code, signal });
    this.setState(session, "exited", { exitCode: code, exitReason: signal ? `signal ${signal}` : `exit ${code}` });
  }

  // ---- connections -------------------------------------------------------------------------------------------

  private onConnection(socket: Socket): void {
    this.connections.add(socket);
    socket.setEncoding("utf8");
    const splitter = new FrameSplitter();
    socket.on("data", (chunk: string) => {
      const { lines, oversized } = splitter.push(chunk);
      if (oversized) {
        socket.write(buildError("?", "malformed_frame", "A frame was larger than the limit and was dropped."));
      }
      for (const line of lines) {
        void this.onLine(socket, line);
      }
    });
    socket.on("close", () => {
      this.connections.delete(socket);
      for (const session of this.sessions.values()) {
        for (const [key, subscriber] of session.subscribers) {
          if (subscriber.socket === socket) {
            session.subscribers.delete(key);
          }
        }
      }
    });
    socket.on("error", (error) => logger.debug("connection error", { error: serializeError(error) }));
  }

  private async onLine(socket: Socket, line: string): Promise<void> {
    const decoded = decodeFrame(line);
    if (!decoded.ok) {
      socket.write(buildError(decoded.id ?? "?", decoded.code, decoded.message));
      if (decoded.code === "protocol_mismatch") {
        socket.end();
      }
      return;
    }
    if (!("op" in decoded.frame)) {
      socket.write(buildError(decoded.frame.id, "malformed_frame", "Only requests are accepted by the host."));
      return;
    }
    const frame = decoded.frame as RequestFrame;
    const quiet = VERBOSE_FREE_OPS.has(frame.op);
    const requestLog = quiet
      ? undefined
      : logRequestStart(logger, {
          route: `agent-host:${frame.op}`,
          method: "SOCKET",
          projectId: "projectId" in frame ? str(frame.projectId) || undefined : undefined,
          sessionId: "appSessionId" in frame ? str(frame.appSessionId) || undefined : undefined,
          runtimeSessionId: "runtimeSessionId" in frame ? str(frame.runtimeSessionId) || undefined : undefined
        });
    try {
      const result = await this.dispatch(socket, frame);
      if (!socket.destroyed) {
        socket.write(buildOk(frame.id, result));
      }
      if (frame.op === "subscribe") {
        const subscribe = frame as unknown as SubscribeFrame;
        void this.replayAndAttach(socket, subscribe).catch((error) => {
          logger.error("replay failed", { runtimeSessionId: str(subscribe.runtimeSessionId), error: serializeError(error) });
          // The subscriber reconnects and asks again from its last offset.
          socket.destroy();
        });
      }
      if (requestLog) {
        logRequestEnd(logger, requestLog, 200);
      }
    } catch (error) {
      const code: HostErrorCode = error instanceof HostError ? error.code : "internal";
      const message = error instanceof Error ? error.message : "The host failed to handle the request.";
      if (requestLog) {
        if (error instanceof HostError) {
          logRequestEnd(logger, requestLog, 400, { code, message });
        } else {
          logRequestError(logger, requestLog, error);
        }
      }
      if (!socket.destroyed) {
        socket.write(buildError(frame.id, code, error instanceof HostError ? message : "The host failed to handle the request."));
      }
    }
  }

  // ---- operations --------------------------------------------------------------------------------------------

  private async dispatch(socket: Socket, frame: RequestFrame): Promise<unknown> {
    const request = frame as RequestFrame & HostRequest;
    switch (request.op) {
      case "hello":
        return this.info();
      case "start":
        return this.opStart(request);
      case "send":
        return this.opSend(request.runtimeSessionId, request.text);
      case "permission":
        return this.opPermission(request);
      case "interrupt":
        return this.opInterrupt(request.runtimeSessionId);
      case "stop":
        return this.opStop(request.runtimeSessionId);
      case "pause":
        return this.pause(request.runtimeSessionId, request.timeoutMs, request.reason ?? "manual");
      case "resume":
        return this.opResume(request);
      case "status":
        return this.opStatus(request.runtimeSessionId);
      case "subscribe":
        return this.opSubscribe(socket, frame.id, request);
      case "unsubscribe":
        return this.opUnsubscribe(request.subscriptionId);
      case "drain":
        return this.drain(request.timeoutMs);
      case "undrain":
        this.draining = false;
        return this.info();
      case "remove_temp":
        return this.opRemoveTemp(request.runtimeSessionId, request.projectId);
      default:
        throw new HostError("unknown_op", "Unknown operation.");
    }
  }

  private require(runtimeSessionId: unknown): LiveSession {
    const id = str(runtimeSessionId);
    if (!id) {
      throw new HostError("invalid_request", "runtimeSessionId is required.");
    }
    const session = this.sessions.get(id);
    if (!session) {
      throw new HostError("not_found", "The host has no conversation with this id.");
    }
    return session;
  }

  private requireLive(runtimeSessionId: unknown): LiveSession & { manager: ClaudeSessionManager } {
    const session = this.require(runtimeSessionId);
    if (!session.manager || !isLiveState(session.info.state)) {
      throw new HostError("not_running", `The conversation is ${session.info.state}, not running.`);
    }
    return session as LiveSession & { manager: ClaudeSessionManager };
  }

  private assertCwdAllowed(cwd: string): string {
    const resolved = resolve(cwd);
    const roots = (this.options.allowedCwdRoots ?? [resolveSourceCodeRoot()]).map((root) => resolve(root));
    const inside = roots.some((root) => {
      const rel = relative(root, resolved);
      return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    });
    if (!inside) {
      throw new HostError("invalid_request", "The working directory is outside the project code folder.");
    }
    return resolved;
  }

  private assertSnapshotDirAllowed(snapshotDir: string): string {
    const resolved = resolve(snapshotDir);
    const root = resolve(this.options.snapshotRoot ?? resolve(dirname(dirname(this.options.statePath)), "runtime-sessions"));
    if (!resolved.startsWith(`${root}${sep}`)) {
      throw new HostError("invalid_request", "The log folder is outside the runtime sessions folder.");
    }
    return resolved;
  }

  private spawnProcess(session: LiveSession, message: string | undefined, env: Record<string, string> | undefined, resumeSessionId: string | undefined): void {
    const identity = (this.options.resolveIdentity ?? ((projectId: string) => ensureProjectUnixIdentity(projectId)))(session.info.projectId);
    const buildEnv = this.options.buildEnv ?? withProjectEnv;
    const baseEnv = buildEnv(session.info.projectId, env as NodeJS.ProcessEnv | undefined);
    // Set after the environment is built, so an inherited or requested TMPDIR never wins over the private folder.
    const tempFolder = this.conversationTempFolder(session.info, identity);
    const snapshotDir = session.info.snapshotDir;
    const manager = new ClaudeSessionManager(
      {
        cwd: session.info.cwd,
        uid: identity.uid,
        gid: identity.gid,
        env: tempFolder ? { ...baseEnv, TMPDIR: tempFolder } : baseEnv,
        maxTurns: session.options.maxTurns,
        permissionMode: session.options.permissionMode,
        allowedTools: session.options.allowedTools,
        disallowedTools: session.options.disallowedTools,
        systemPrompt: session.options.systemPrompt,
        claudeBinary: session.options.claudeBinary,
        model: session.options.model,
        effort: session.options.effort,
        resumeSessionId,
        onStdinWrite: (payload) => appendRuntimeStdin(snapshotDir, payload as unknown as Record<string, unknown>),
        onStdoutLine: (line) => appendRuntimeStdout(snapshotDir, line)
      },
      { mode: "cli_login" },
      this.options.spawnImpl
    );
    session.manager = manager;
    session.stopping = false;
    manager.on("event", (event: ClaudeEvent) => this.onManagerEvent(session, event));
    manager.on("exit", (code: number | null, signal: NodeJS.Signals | null) => this.onManagerExit(session, manager, code, signal));
    manager.on("error", () => undefined);
    manager.start(message ?? "");
    if (!message?.trim()) {
      this.setState(session, "idle");
    }
  }

  /**
   * The conversation's private temp folder: the recorded one, or a new one. Undefined when the feature is off or
   * anything is wrong; the conversation then starts without one. The record is saved before the folder is made.
   */
  private conversationTempFolder(info: HostSessionInfo, identity: { uid: number; gid: number }): string | undefined {
    const root = this.options.tempRoot;
    if (!root) {
      return undefined;
    }
    const { runtimeSessionId, appSessionId, projectId } = info;
    const context = { projectId, sessionId: appSessionId, runtimeSessionId };
    try {
      prepareTempRoot(root, this.options.ownerUid ?? 0);
      const own = Array.from(this.tempFolders.values()).filter((record) => record.runtimeSessionId === runtimeSessionId);
      // The app removes by conversation once its app session ended, so every folder follows the current app session.
      for (const record of own) {
        record.appSessionId = appSessionId;
      }
      const current = own.find(
        (record) => record.projectId === projectId && !record.failedAt && !this.removing.has(record.name) && isOwnTempFolder(root, record.name, identity.uid)
      );
      if (current) {
        return join(root, current.name);
      }
      const record: TempRecord = { name: newTempName(), runtimeSessionId, appSessionId, projectId, uid: identity.uid, gid: identity.gid };
      this.tempFolders.set(record.name, record);
      try {
        if (!this.saveState()) {
          throw new Error("state not saved");
        }
        return createTempFolder(root, record);
      } catch (error) {
        this.tempFolders.delete(record.name);
        throw error;
      }
    } catch (error) {
      logger.warn("starting a conversation without a private temp folder", { ...context, error: serializeError(safeTempError(error)) });
      return undefined;
    }
  }

  /** Starts removing an ended conversation's temp folders in the background. The request carries ids only. */
  private opRemoveTemp(runtimeSessionId: string, projectId: string): { started: number } {
    const session = this.require(runtimeSessionId);
    const root = this.options.tempRoot;
    if (!root) {
      throw new HostError("invalid_request", "This host has no temp folders.");
    }
    const records = Array.from(this.tempFolders.values()).filter((record) => record.runtimeSessionId === session.info.runtimeSessionId);
    if (records.some((record) => record.projectId !== str(projectId))) {
      throw new HostError("invalid_request", "The temp folder belongs to another project.");
    }
    if (session.manager || isLiveState(session.info.state) || session.info.state === "paused") {
      throw new HostError("already_running", "The conversation is running or paused: its temp folder stays.");
    }
    const idle = records.filter((record) => !this.removing.has(record.name));
    if (records.length && !idle.length) {
      throw new HostError("already_running", "The temp folder is already being removed.");
    }
    const now = this.now();
    const due = idle.filter((record) => !record.failedAt || now - Date.parse(record.failedAt) >= REMOVAL_RETRY_MS);
    if (idle.length && !due.length) {
      throw new HostError("invalid_request", "Removing the temp folder failed less than 10 minutes ago.");
    }
    for (const record of due) {
      this.removing.add(record.name);
      void this.removeTempRecord(root, record);
    }
    return { started: due.length };
  }

  private async removeTempRecord(root: string, record: TempRecord): Promise<void> {
    try {
      await (this.options.removeTemp ?? removeTempFolder)(root, this.options.ownerUid ?? 0, record);
      this.tempFolders.delete(record.name);
    } catch (error) {
      record.failedAt = new Date(this.now()).toISOString();
      logger.warn("could not remove a temp folder", {
        projectId: record.projectId,
        sessionId: record.appSessionId,
        runtimeSessionId: record.runtimeSessionId,
        error: serializeError(safeTempError(error))
      });
    } finally {
      this.removing.delete(record.name);
      if (!this.closed) {
        this.saveState();
      }
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private opStart(request: Extract<HostRequest, { op: "start" }>): HostSessionInfo {
    const runtimeSessionId = str(request.runtimeSessionId);
    const projectId = str(request.projectId);
    const appSessionId = str(request.appSessionId);
    if (!runtimeSessionId || !projectId || !appSessionId || !str(request.cwd) || !str(request.snapshotDir)) {
      throw new HostError("invalid_request", "runtimeSessionId, appSessionId, projectId, cwd and snapshotDir are required.");
    }
    if (this.draining) {
      throw new HostError("draining", "The agent host is being updated and starts no new work.");
    }
    const existing = this.sessions.get(runtimeSessionId);
    if (existing?.manager && isLiveState(existing.info.state)) {
      throw new HostError("already_running", "This conversation already has a running process.");
    }
    if (existing?.info.state === "paused") {
      throw new HostError("not_running", "This conversation is paused: resume it instead of starting it.");
    }
    const cwd = this.assertCwdAllowed(request.cwd);
    const snapshotDir = this.assertSnapshotDirAllowed(request.snapshotDir);
    const options = request.options ?? {};
    const resumeSessionId = str(options.resumeSessionId) || existing?.info.claudeSessionId || undefined;
    if (request.messageKind === "execution" && resumeSessionId) {
      // The execution prompt belongs to the first message of a conversation only: re-sending it made agents redo work.
      throw new HostError("execution_prompt_refused", "The conversation already exists: send a continuation message, not the execution prompt.");
    }
    ensureRuntimeSnapshotDir(snapshotDir);
    const session: LiveSession = existing ?? {
      info: {
        runtimeSessionId,
        appSessionId,
        projectId,
        cwd,
        snapshotDir,
        state: "starting",
        costUsd: 0,
        nextOffset: countEventLines(snapshotDir, { sessionId: appSessionId, runtimeSessionId }),
        startedAt: nowIso(),
        updatedAt: nowIso()
      },
      options,
      costBase: 0,
      emitter: new EventEmitter(),
      stopping: false,
      subscribers: new Map()
    };
    session.emitter.setMaxListeners(0);
    session.options = { ...options, resumeSessionId: undefined };
    session.costBase = session.info.costUsd;
    session.info = { ...session.info, cwd, projectId, appSessionId, state: "starting", exitCode: undefined, exitReason: undefined, pausedAt: undefined, pauseReason: undefined, updatedAt: nowIso() };
    this.sessions.set(runtimeSessionId, session);
    try {
      this.spawnProcess(session, request.message, request.env, resumeSessionId);
    } catch (error) {
      this.setState(session, "exited", { exitReason: "spawn_failed" });
      throw new HostError("spawn_failed", error instanceof Error ? error.message : "The Claude process could not be started.");
    }
    if (request.message?.trim()) {
      this.appendEvent(session, request.messageKind === "execution" ? { type: "user_message", text: "", hidden: true } : { type: "user_message", text: request.message.trim() });
    }
    this.setState(session, session.info.state);
    return session.info;
  }

  private opSend(runtimeSessionId: string, text: string): HostSessionInfo {
    const session = this.requireLive(runtimeSessionId);
    if (session.pausing || this.draining) {
      throw new HostError("draining", "The conversation is being paused for an update; send the message after it resumes.");
    }
    const trimmed = str(text);
    if (!trimmed) {
      throw new HostError("invalid_request", "text is required.");
    }
    this.appendEvent(session, { type: "user_message", text: trimmed });
    session.manager.sendMessage(trimmed);
    this.setState(session, "running");
    return session.info;
  }

  private opPermission(request: Extract<HostRequest, { op: "permission" }>): HostSessionInfo {
    const session = this.requireLive(request.runtimeSessionId);
    if (!str(request.toolUseId) || typeof request.granted !== "boolean") {
      throw new HostError("invalid_request", "toolUseId and granted are required.");
    }
    session.manager.respondToPermission(str(request.toolUseId), request.granted, request.message);
    return session.info;
  }

  private opInterrupt(runtimeSessionId: string): HostSessionInfo {
    const session = this.requireLive(runtimeSessionId);
    session.manager.interrupt();
    this.appendEvent(session, { type: "notice", code: "interrupted", message: "The current turn was interrupted." });
    return session.info;
  }

  private async opStop(runtimeSessionId: string): Promise<HostSessionInfo> {
    const session = this.require(runtimeSessionId);
    if (session.manager) {
      const manager = session.manager;
      session.stopping = true;
      await manager.stop();
      session.manager = undefined;
      session.costBase = session.info.costUsd;
      this.appendEvent(session, { type: "notice", code: "stopped", message: "The conversation's process was stopped." });
      this.setState(session, "exited", { exitReason: "stopped", exitCode: null });
    } else if (session.info.state === "paused") {
      this.setState(session, "exited", { exitReason: "stopped", pausedAt: undefined, pauseReason: undefined });
    }
    return session.info;
  }

  private waitFor(session: LiveSession, predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    if (predicate()) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolveWait) => {
      const finish = (value: boolean) => {
        clearTimeout(timer);
        session.emitter.off("state", check);
        resolveWait(value);
      };
      const check = () => {
        if (predicate()) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      session.emitter.on("state", check);
    });
  }

  /**
   * Pauses a conversation at a turn boundary: waits for the current turn's result (interrupting it after `timeoutMs`),
   * records the Claude session id and stops the process. The conversation continues later with `resume`.
   */
  pause(runtimeSessionId: string, timeoutMs: number | undefined, reason: PauseReason): Promise<HostSessionInfo> {
    const session = this.require(runtimeSessionId);
    if (session.info.state === "paused") {
      return Promise.resolve(session.info);
    }
    if (session.pausing) {
      return session.pausing;
    }
    if (!session.manager || !isLiveState(session.info.state)) {
      throw new HostError("not_running", `The conversation is ${session.info.state}, not running.`);
    }
    const waitMs = timeoutMs ?? this.options.pauseTimeoutMs ?? DEFAULT_PAUSE_TIMEOUT_MS;
    const graceMs = this.options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    const atBoundary = () => session.info.state !== "running" && session.info.state !== "starting";
    session.pausing = (async () => {
      let interrupted = false;
      if (!(await this.waitFor(session, atBoundary, waitMs))) {
        interrupted = true;
        session.manager?.interrupt();
        this.appendEvent(session, { type: "notice", code: "interrupted", message: "The turn did not finish in time and was interrupted to pause the conversation." });
        await this.waitFor(session, atBoundary, graceMs);
      }
      const manager = session.manager;
      session.stopping = true;
      if (manager) {
        await manager.stop();
      }
      session.manager = undefined;
      session.costBase = session.info.costUsd;
      if (!session.info.claudeSessionId) {
        this.setState(session, "exited", { exitReason: "no_conversation_id" });
        throw new HostError("pause_failed", "The conversation has no Claude session id yet, so it cannot be resumed.");
      }
      this.appendEvent(session, { type: "notice", code: "paused", message: interrupted ? "Paused (the current turn was interrupted)." : "Paused at the end of a turn." });
      this.setState(session, "paused", { pausedAt: nowIso(), pauseReason: reason });
      return session.info;
    })().finally(() => {
      session.pausing = undefined;
      session.stopping = false;
    });
    return session.pausing;
  }

  private opResume(request: Extract<HostRequest, { op: "resume" }>): HostSessionInfo {
    const session = this.require(request.runtimeSessionId);
    if (this.draining) {
      throw new HostError("draining", "The agent host is being updated and resumes nothing yet.");
    }
    if (session.manager && isLiveState(session.info.state)) {
      throw new HostError("already_running", "This conversation already has a running process.");
    }
    const claudeSessionId = session.info.claudeSessionId;
    if (!claudeSessionId) {
      throw new HostError("no_conversation", "The conversation has no Claude session id, so it cannot be resumed.");
    }
    // Only a short continuation goes into a resumed conversation; the execution prompt is never re-sent.
    const message = str(request.message) || CONTINUATION_MESSAGE;
    this.setState(session, "starting", { pausedAt: undefined, pauseReason: undefined, exitCode: undefined, exitReason: undefined });
    try {
      this.spawnProcess(session, message, request.env, claudeSessionId);
    } catch (error) {
      this.setState(session, "exited", { exitReason: "spawn_failed" });
      throw new HostError("spawn_failed", error instanceof Error ? error.message : "The Claude process could not be started.");
    }
    this.appendEvent(session, { type: "notice", code: "resumed", message: "The conversation was resumed." });
    this.appendEvent(session, { type: "user_message", text: message });
    return session.info;
  }

  private opStatus(runtimeSessionId?: string): { host: HostInfo; sessions: HostSessionInfo[]; tempFolders?: HostTempFolder[] } {
    if (str(runtimeSessionId)) {
      return { host: this.info(), sessions: [this.require(runtimeSessionId).info] };
    }
    const sessions = Array.from(this.sessions.values()).map((session) => session.info);
    if (!this.options.tempRoot) {
      return { host: this.info(), sessions };
    }
    const tempFolders = Array.from(this.tempFolders.values()).map(({ runtimeSessionId: id, appSessionId, projectId }) => ({ runtimeSessionId: id, appSessionId, projectId }));
    return { host: this.info(), sessions, tempFolders };
  }

  private opSubscribe(socket: Socket, subscriptionId: string, request: Extract<HostRequest, { op: "subscribe" }>): { info: HostSessionInfo; fromOffset: number } {
    const session = this.require(request.runtimeSessionId);
    const from = Math.min(Math.max(0, Math.floor(Number(request.fromOffset ?? 0)) || 0), session.info.nextOffset);
    return { info: session.info, fromOffset: from };
  }

  /**
   * Called right after the subscribe response is written: pushes the logged events from the offset in pages, waiting for
   * the socket between pages. Once the cursor reaches the end of the log, the state is pushed and the subscriber
   * registered in the same synchronous step, so no event falls between the replay and the live tail.
   */
  private async replayAndAttach(socket: Socket, request: SubscribeFrame): Promise<void> {
    const session = this.sessions.get(str(request.runtimeSessionId));
    if (!session || socket.destroyed) {
      return;
    }
    let cursor = Math.min(Math.max(0, Math.floor(Number(request.fromOffset ?? 0)) || 0), session.info.nextOffset);
    this.replays.set(request.id, socket);
    try {
      while (cursor < session.info.nextOffset) {
        const page = this.readEvents(session, cursor, REPLAY_PAGE_EVENTS);
        if (!page.length) {
          break;
        }
        for (const entry of page) {
          socket.write(encodeFrame({ v: PROTOCOL_VERSION, id: request.id, push: "event", offset: entry.offset, at: entry.at, event: entry.event }));
        }
        cursor += page.length;
        if (cursor >= session.info.nextOffset) {
          break;
        }
        await nextTurn(socket);
        // Cancelled (unsubscribe) or disconnected meanwhile.
        if (socket.destroyed || this.replays.get(request.id) !== socket) {
          return;
        }
      }
      socket.write(encodeFrame({ v: PROTOCOL_VERSION, id: request.id, push: "state", state: session.info }));
      session.subscribers.set(`${request.id}`, { socket, subscriptionId: request.id });
    } finally {
      if (this.replays.get(request.id) === socket) {
        this.replays.delete(request.id);
      }
    }
  }

  private opUnsubscribe(subscriptionId: string): { ok: true } {
    this.replays.delete(subscriptionId);
    for (const session of this.sessions.values()) {
      session.subscribers.delete(subscriptionId);
    }
    return { ok: true };
  }

  /**
   * Update flow: stop accepting work, then pause every conversation with a turn running at the end of that turn. The
   * pause set is persisted (state file) so the app can resume it once the host runs the new version, even after a host
   * crash. An idle conversation is left alone: its turn is over, and it may wait for a person's answer. Nothing can begin
   * in it while the host drains, its process ends with the host, and a later message starts it again with `--resume`.
   */
  async drain(timeoutMs?: number): Promise<{ paused: string[]; failed: Array<{ runtimeSessionId: string; message: string }>; info: HostInfo }> {
    this.draining = true;
    logger.info("drain started", { sessions: this.sessions.size });
    const working = Array.from(this.sessions.values()).filter((session) => session.info.state === "starting" || session.info.state === "running");
    const paused: string[] = [];
    const failed: Array<{ runtimeSessionId: string; message: string }> = [];
    await Promise.all(
      working.map(async (session) => {
        try {
          await this.pause(session.info.runtimeSessionId, timeoutMs, "drain");
          paused.push(session.info.runtimeSessionId);
        } catch (error) {
          failed.push({ runtimeSessionId: session.info.runtimeSessionId, message: error instanceof Error ? error.message : "pause failed" });
        }
      })
    );
    this.saveState();
    logger.info("drain finished", { paused: paused.length, failed: failed.length });
    return { paused, failed, info: this.info() };
  }
}
