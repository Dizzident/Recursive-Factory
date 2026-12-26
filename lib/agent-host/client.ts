import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import type { Socket } from "node:net";

import type { ClaudeEvent } from "@/lib/claude/types";
import { resolveAgentHostSocketPath } from "@/lib/agent-host/paths";
import { FrameSplitter, PROTOCOL_VERSION, buildRequest, decodeFrame } from "@/lib/agent-host/protocol";
import type { HostErrorCode, HostInfo, HostRequest, HostSessionInfo, HostTempFolder } from "@/lib/agent-host/protocol";

// Next.js loads separate copies of a module for the boot-time runtime (instrumentation: scheduler, autopilot) and for
// route bundles, so an error made by one copy's class failed `instanceof` against the other copy's class. Each class
// therefore recognises its errors by name and shape, which keeps every `instanceof` check working across copies.
function isNamedError(value: unknown, name: string, field: string): boolean {
  return value instanceof Error && value.name === name && field in value;
}

/** The app cannot reach the host (not running, socket missing, no permission, timed out). Retryable. */
export class HostUnreachable extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    return isNamedError(value, "HostUnreachable", "code");
  }
  readonly code = "agent_host_unreachable" as const;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HostUnreachable";
  }
}

/** The host speaks another protocol version. Not retryable until one side is updated. */
export class ProtocolMismatch extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    return isNamedError(value, "ProtocolMismatch", "code");
  }
  readonly code = "agent_host_protocol_mismatch" as const;
  readonly hostProtocol?: number;
  constructor(message: string, hostProtocol?: number) {
    super(message);
    this.name = "ProtocolMismatch";
    this.hostProtocol = hostProtocol;
  }
}

/**
 * The host answers, but its version cannot do what the app needs. Waits for an administrator's update. It is not
 * unreachable: other work on it goes on, so it must not start the backoff for a host that is away.
 */
export class HostOutdated extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    return isNamedError(value, "HostOutdated", "code");
  }
  readonly code = "agent_host_outdated" as const;
  constructor(message: string) {
    super(message);
    this.name = "HostOutdated";
  }
}

/** The host understood the request and refused it (unknown conversation, draining, ...). */
export class HostRequestError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    return isNamedError(value, "HostRequestError", "hostCode");
  }
  readonly hostCode: HostErrorCode;
  constructor(hostCode: HostErrorCode, message: string) {
    super(message);
    this.name = "HostRequestError";
    this.hostCode = hostCode;
  }
}

export interface HostClientOptions {
  socketPath?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface HostSubscriptionHandlers {
  onEvent: (offset: number, at: string, event: ClaudeEvent) => void;
  onState?: (info: HostSessionInfo) => void;
  /** The connection ended: `error` is set when it was not closed by the caller. */
  onClose?: (error?: Error) => void;
}

export interface HostSubscription {
  /** Resolves once the host accepted the subscription (and replay starts), rejects with the connection error. */
  ready: Promise<{ info: HostSessionInfo; fromOffset: number }>;
  close: () => void;
}

function describeConnectError(error: NodeJS.ErrnoException, socketPath: string): string {
  switch (error.code) {
    case "ENOENT":
      return `The agent host is not running (no socket at ${socketPath}).`;
    case "ECONNREFUSED":
      return "The agent host refused the connection (it is starting or has stopped).";
    case "EACCES":
    case "EPERM":
      return `No permission to use the agent host socket ${socketPath} (only root may).`;
    default:
      return `Could not connect to the agent host: ${error.message}`;
  }
}

export class HostClient {
  readonly socketPath: string;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;

  constructor(options: HostClientOptions = {}) {
    this.socketPath = options.socketPath ?? resolveAgentHostSocketPath();
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  private open(): Promise<Socket> {
    return new Promise<Socket>((resolveSocket, rejectSocket) => {
      const socket = connect(this.socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        rejectSocket(new HostUnreachable("Timed out connecting to the agent host."));
      }, this.connectTimeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.removeAllListeners("error");
        socket.setEncoding("utf8");
        resolveSocket(socket);
      });
      socket.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        rejectSocket(new HostUnreachable(describeConnectError(error, this.socketPath), { cause: error }));
      });
    });
  }

  /** One request on its own short connection. Throws HostUnreachable, ProtocolMismatch or HostRequestError. */
  async request<T>(request: HostRequest, options: { timeoutMs?: number } = {}): Promise<T> {
    const socket = await this.open();
    const id = randomUUID();
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    return new Promise<T>((resolveRequest, rejectRequest) => {
      const splitter = new FrameSplitter();
      let settled = false;
      const finish = (action: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        action();
      };
      const timer = setTimeout(() => finish(() => rejectRequest(new HostUnreachable("The agent host did not answer in time."))), timeoutMs);
      socket.on("data", (chunk: string) => {
        for (const line of splitter.push(chunk).lines) {
          const decoded = decodeFrame(line);
          if (!decoded.ok) {
            if (decoded.code === "protocol_mismatch") {
              finish(() => rejectRequest(new ProtocolMismatch(decoded.message, decoded.version)));
            } else {
              finish(() => rejectRequest(new HostUnreachable(`The agent host sent an unreadable answer: ${decoded.message}`)));
            }
            return;
          }
          const frame = decoded.frame;
          if (!("ok" in frame)) {
            continue;
          }
          if (frame.ok) {
            finish(() => resolveRequest(frame.result as T));
          } else if (frame.error.code === "protocol_mismatch") {
            finish(() => rejectRequest(new ProtocolMismatch(frame.error.message, frame.error.hostProtocol)));
          } else {
            finish(() => rejectRequest(new HostRequestError(frame.error.code, frame.error.message)));
          }
          return;
        }
      });
      socket.on("error", (error) => finish(() => rejectRequest(new HostUnreachable(`Lost the connection to the agent host: ${error.message}`, { cause: error }))));
      socket.on("close", () => finish(() => rejectRequest(new HostUnreachable("The agent host closed the connection before answering."))));
      socket.write(buildRequest(id, request));
    });
  }

  hello(): Promise<HostInfo> {
    return this.request<HostInfo>({ op: "hello", client: "web" });
  }

  status(runtimeSessionId?: string): Promise<{ host: HostInfo; sessions: HostSessionInfo[]; tempFolders?: HostTempFolder[] }> {
    return this.request({ op: "status", runtimeSessionId });
  }

  /** Asks the host to delete an ended conversation's private temp folder. */
  removeTemp(runtimeSessionId: string, projectId: string): Promise<{ started: number }> {
    return this.request({ op: "remove_temp", runtimeSessionId, projectId });
  }

  /**
   * Subscribes to a conversation: every logged event from `fromOffset` is pushed first (replay), then live events as
   * they happen. The connection is dedicated to the subscription; close() ends it.
   */
  subscribe(runtimeSessionId: string, fromOffset: number, handlers: HostSubscriptionHandlers): HostSubscription {
    let socketRef: Socket | undefined;
    let closedByCaller = false;
    let readySettled = false;
    let resolveReady!: (value: { info: HostSessionInfo; fromOffset: number }) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<{ info: HostSessionInfo; fromOffset: number }>((resolveFn, rejectFn) => {
      resolveReady = resolveFn;
      rejectReady = rejectFn;
    });
    // A caller that only uses the callbacks must not trigger an unhandled rejection.
    ready.catch(() => undefined);
    const id = randomUUID();

    const closeWith = (error?: Error) => {
      if (!readySettled) {
        readySettled = true;
        rejectReady(error ?? new HostUnreachable("The subscription was closed before it started."));
      }
      socketRef?.destroy();
      handlers.onClose?.(closedByCaller ? undefined : error ?? new HostUnreachable("The agent host closed the subscription."));
      handlers.onClose = undefined;
    };

    void this.open().then(
      (socket) => {
        if (closedByCaller) {
          socket.destroy();
          return;
        }
        socketRef = socket;
        const splitter = new FrameSplitter();
        socket.on("data", (chunk: string) => {
          const { lines } = splitter.push(chunk);
          for (const line of lines) {
            const decoded = decodeFrame(line);
            if (!decoded.ok) {
              closeWith(decoded.code === "protocol_mismatch" ? new ProtocolMismatch(decoded.message, decoded.version) : new HostUnreachable(decoded.message));
              return;
            }
            const frame = decoded.frame;
            if ("ok" in frame) {
              if (frame.ok) {
                readySettled = true;
                resolveReady(frame.result as { info: HostSessionInfo; fromOffset: number });
              } else if (frame.error.code === "protocol_mismatch") {
                closeWith(new ProtocolMismatch(frame.error.message, frame.error.hostProtocol));
                return;
              } else {
                closeWith(new HostRequestError(frame.error.code, frame.error.message));
                return;
              }
            } else if ("push" in frame && frame.id === id) {
              if (frame.push === "event") {
                handlers.onEvent(frame.offset, frame.at, frame.event);
              } else if (frame.push === "state") {
                handlers.onState?.(frame.state);
              } else {
                closeWith(undefined);
                return;
              }
            }
          }
        });
        socket.on("error", (error) => closeWith(new HostUnreachable(`Lost the connection to the agent host: ${error.message}`, { cause: error })));
        socket.on("close", () => closeWith());
        socket.write(buildRequest(id, { op: "subscribe", runtimeSessionId, fromOffset }));
      },
      (error: Error) => closeWith(error)
    );

    return {
      ready,
      close: () => {
        closedByCaller = true;
        socketRef?.destroy();
        if (!readySettled) {
          readySettled = true;
          rejectReady(new HostUnreachable("The subscription was closed."));
        }
      }
    };
  }
}

// ---- shared client ------------------------------------------------------------------------------------------

const globalClient = globalThis as typeof globalThis & { __rfHostClient?: HostClient; __rfHostClientOverride?: HostClient };

export function getHostClient(): HostClient {
  if (globalClient.__rfHostClientOverride) {
    return globalClient.__rfHostClientOverride;
  }
  const current = globalClient.__rfHostClient;
  if (!current || current.socketPath !== resolveAgentHostSocketPath()) {
    globalClient.__rfHostClient = new HostClient();
  }
  return globalClient.__rfHostClient as HostClient;
}

/** Tests point the app at an in-process host. */
export function setHostClientForTests(client: HostClient | undefined): void {
  globalClient.__rfHostClientOverride = client;
}

// ---- backoff ------------------------------------------------------------------------------------------------

/** Delay before retry `attempt` (0-based): 1s, 2s, 4s ... capped at `maxMs`. */
export function backoffDelayMs(attempt: number, baseMs = 1000, maxMs = 30_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
}

export function isHostUnreachable(error: unknown): error is HostUnreachable {
  return error instanceof HostUnreachable;
}

export { PROTOCOL_VERSION };
