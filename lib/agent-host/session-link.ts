import { EventEmitter } from "node:events";

import {
  HostRequestError,
  HostOutdated,
  HostUnreachable,
  ProtocolMismatch,
  backoffDelayMs,
  getHostClient
} from "@/lib/agent-host/client";
import type { HostClient, HostSubscription } from "@/lib/agent-host/client";
import { HOST_FEATURE_MODEL, isLiveState } from "@/lib/agent-host/protocol";
import type { HostSessionInfo, HostSessionState, HostSpawnOptions } from "@/lib/agent-host/protocol";
import { getRuntimeSessionById, updateRuntimeSession } from "@/lib/claude/runtime-session-repo";
import type { ClaudeEvent } from "@/lib/claude/types";
import { getProjectById, patchSession } from "@/lib/mock-db";
import { getRoleModel, ModelRefusedError, roleModelHold } from "@/lib/role-models";
import { getLogger, serializeError } from "@/lib/logging/logger";

const logger = getLogger("agent-host.link");

export interface HostStartParams {
  appSessionId: string;
  projectId: string;
  cwd: string;
  snapshotDir: string;
  /** Credentials only (never the app's environment); the host builds the project environment itself. */
  env?: Record<string, string>;
  /** The model and effort are not the caller's to choose: `attachOrStart` adds the project's builder setting. */
  options: Omit<HostSpawnOptions, "model" | "effort">;
  /** First message of a process the host starts now (the execution prompt, or a continuation). */
  message?: string;
  messageKind: "execution" | "continuation";
  /** Sent instead when a process is already running (it is never given the execution prompt again). */
  followUp?: string;
}

export type AttachMode = "attached" | "started" | "paused";

/** Names of the environment variables a conversation may be given by the app: Claude credentials only. */
const CREDENTIAL_ENV = /^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_[A-Z_]+|CLAUDE_CONFIG_DIR)$/;

export function credentialEnvOnly(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (typeof value === "string" && CREDENTIAL_ENV.test(name)) {
      result[name] = value;
    }
  }
  return result;
}

/**
 * The app's handle on a conversation the agent host owns. It looks like the in-process session manager the app used
 * to hold (events: "event", "exit", "error"), but the process lives in the host: this object only forwards commands
 * and follows the host's event log from a durable cursor (the runtime session row's `hostLastOffset`). Losing it (an
 * app restart) loses nothing: a new link continues from the cursor.
 */
export class HostSessionLink extends EventEmitter {
  readonly runtimeSessionId: string;
  readonly appSessionId: string;
  readonly projectId: string;
  readonly snapshotDir: string;

  private readonly client: HostClient;
  private state?: HostSessionState;
  private claudeSessionId?: string;
  private subscription?: HostSubscription;
  private closed = false;
  private resubscribeTimer?: NodeJS.Timeout;
  private attempt = 0;
  private exitEmitted = false;
  private cursor: number;

  constructor(input: { runtimeSessionId: string; appSessionId: string; projectId: string; snapshotDir: string; client?: HostClient }) {
    super();
    this.runtimeSessionId = input.runtimeSessionId;
    this.appSessionId = input.appSessionId;
    this.projectId = input.projectId;
    this.snapshotDir = input.snapshotDir;
    this.client = input.client ?? getHostClient();
    const row = getRuntimeSessionById(input.runtimeSessionId);
    this.cursor = row?.hostLastOffset ?? 0;
    this.claudeSessionId = row?.claudeSessionId;
    this.state = row?.hostOwned ? (row.hostState as HostSessionState | undefined) : undefined;
  }

  getClaudeSessionId(): string | undefined {
    return this.claudeSessionId;
  }

  getState(): HostSessionState | undefined {
    return this.state;
  }

  /** True while the host runs the conversation's process (starting, running or waiting for the next message). */
  isRunning(): boolean {
    return isLiveState(this.state);
  }

  /** A closed link no longer follows the host (the conversation exited); a new link takes over for a restart. */
  isClosed(): boolean {
    return this.closed;
  }

  isPaused(): boolean {
    return this.state === "paused";
  }

  /**
   * Makes the conversation run: attaches to the host's process when there is one (running, or paused for an update),
   * otherwise starts it. A paused conversation is left paused: the host resumes it after its update.
   */
  async attachOrStart(params: HostStartParams): Promise<AttachMode> {
    let info: HostSessionInfo | undefined;
    try {
      info = (await this.client.status(this.runtimeSessionId)).sessions[0];
    } catch (error) {
      if (!(error instanceof HostRequestError && error.hostCode === "not_found")) {
        throw error;
      }
    }
    if (info && isLiveState(info.state)) {
      this.applyState(info);
      this.follow();
      if (params.followUp?.trim()) {
        await this.sendMessage(params.followUp);
      }
      return "attached";
    }
    if (info?.state === "paused") {
      this.applyState(info);
      this.follow();
      return "paused";
    }
    const passesModel = (await this.client.hello()).features?.includes(HOST_FEATURE_MODEL) === true;
    // Checked here, with nothing awaited before the request: the host has no database and would make the project's
    // user and folders again.
    if (!getProjectById(params.projectId)) {
      throw new Error("This project was deleted.");
    }
    // Read for every new process, whoever starts it: a session that continues after a change uses the new setting.
    const held = roleModelHold(params.projectId, "builder");
    if (held) {
      throw new ModelRefusedError(held);
    }
    const choice = getRoleModel(params.projectId, "builder");
    if ((choice.model || choice.effort) && !passesModel) {
      // It would drop the setting and run its default model unseen.
      throw new HostOutdated("The agent host is too old to be told which model to use. An administrator has to update it (scripts/deploy-agent-host.sh); the session starts by itself after that.");
    }
    const startedAt = new Date().toISOString();
    try {
      const started = await this.client.request<HostSessionInfo>({
        op: "start",
        runtimeSessionId: this.runtimeSessionId,
        appSessionId: params.appSessionId,
        projectId: params.projectId,
        cwd: params.cwd,
        snapshotDir: params.snapshotDir,
        options: { ...params.options, ...choice },
        messageKind: params.messageKind,
        message: params.message,
        env: params.env
      });
      this.applyState(started);
      patchSession(params.appSessionId, { agentModel: { ...choice, startedAt } });
    } catch (error) {
      if (error instanceof HostRequestError && error.hostCode === "already_running") {
        this.follow();
        return "attached";
      }
      throw error;
    }
    this.follow();
    return "started";
  }

  /** Re-attaches to a conversation the host already owns (after an app restart); no process is started. */
  async reattach(): Promise<boolean> {
    try {
      const info = (await this.client.status(this.runtimeSessionId)).sessions[0];
      if (!info) {
        return false;
      }
      this.applyState(info);
      if (info.state !== "exited") {
        this.follow();
      }
      return true;
    } catch (error) {
      if (error instanceof HostRequestError && error.hostCode === "not_found") {
        this.applyState({ state: "exited" } as HostSessionInfo);
        return false;
      }
      throw error;
    }
  }

  async sendMessage(text: string): Promise<void> {
    await this.client.request({ op: "send", runtimeSessionId: this.runtimeSessionId, text });
    this.state = "running";
  }

  async respondToPermission(toolUseId: string, granted: boolean, message?: string): Promise<void> {
    await this.client.request({ op: "permission", runtimeSessionId: this.runtimeSessionId, toolUseId, granted, message });
  }

  async interrupt(): Promise<void> {
    await this.client.request({ op: "interrupt", runtimeSessionId: this.runtimeSessionId });
  }

  async stop(): Promise<void> {
    await this.client.request({ op: "stop", runtimeSessionId: this.runtimeSessionId });
  }

  /** Stops following the conversation; the host's process is not touched. */
  destroy(): void {
    this.closed = true;
    if (this.resubscribeTimer) {
      clearTimeout(this.resubscribeTimer);
      this.resubscribeTimer = undefined;
    }
    this.subscription?.close();
    this.subscription = undefined;
  }

  // ---- following the host -------------------------------------------------------------------------------------

  /** Starts following the host's event log from the durable cursor (idempotent). */
  follow(): void {
    if (this.closed || this.subscription) {
      return;
    }
    const subscription = this.client.subscribe(this.runtimeSessionId, this.cursor, {
      onEvent: (offset, _at, event) => this.handleEvent(offset, event),
      onState: (info) => this.applyState(info),
      onClose: (error) => {
        if (this.subscription === subscription) {
          this.subscription = undefined;
        }
        if (!this.closed && error) {
          this.scheduleResubscribe(error);
        }
      }
    });
    this.subscription = subscription;
    subscription.ready.then(
      () => {
        this.attempt = 0;
      },
      () => undefined
    );
  }

  private scheduleResubscribe(error: Error): void {
    if (this.closed || this.exitEmitted || this.resubscribeTimer) {
      return;
    }
    if (error instanceof HostRequestError && error.hostCode === "not_found") {
      this.applyState({ state: "exited", exitReason: "unknown_to_host" } as HostSessionInfo);
      return;
    }
    const delay = backoffDelayMs(this.attempt);
    this.attempt += 1;
    if (this.attempt === 1 || this.attempt % 10 === 0) {
      logger.warn("lost the agent host, will follow again", {
        runtimeSessionId: this.runtimeSessionId,
        attempt: this.attempt,
        delayMs: delay,
        unreachable: error instanceof HostUnreachable,
        protocolMismatch: error instanceof ProtocolMismatch,
        error: serializeError(error)
      });
    }
    this.resubscribeTimer = setTimeout(() => {
      this.resubscribeTimer = undefined;
      this.follow();
    }, delay);
    this.resubscribeTimer.unref();
  }

  private handleEvent(offset: number, event: ClaudeEvent): void {
    if (offset < this.cursor) {
      return;
    }
    this.cursor = offset + 1;
    try {
      this.emit("event", event);
    } catch (error) {
      logger.error("an event listener failed", { runtimeSessionId: this.runtimeSessionId, offset, error: serializeError(error) });
    }
    updateRuntimeSession(this.runtimeSessionId, { hostLastOffset: this.cursor });
  }

  private applyState(info: HostSessionInfo): void {
    const previous = this.state;
    this.state = info.state;
    if (info.claudeSessionId) {
      this.claudeSessionId = info.claudeSessionId;
    }
    if (getRuntimeSessionById(this.runtimeSessionId)) {
      updateRuntimeSession(this.runtimeSessionId, {
        hostOwned: true,
        hostState: info.state,
        pausedAt: info.state === "paused" ? (info.pausedAt ?? new Date().toISOString()) : null,
        ...(info.claudeSessionId ? { claudeSessionId: info.claudeSessionId } : {})
      });
    }
    if (previous !== info.state) {
      this.emit("state", info.state);
    }
    if (info.state === "exited" && !this.exitEmitted) {
      this.exitEmitted = true;
      this.destroy();
      this.emit("exit", info.exitCode ?? null, null);
    } else if (info.state !== "exited") {
      this.exitEmitted = false;
    }
  }
}
