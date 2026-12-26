import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import type {
  ClaudeEvent,
  ClaudeMessageInput,
  ClaudePermissionResponseInput,
  ClaudeRuntimeAuthInfo,
  ClaudeSessionOptions
} from "@/lib/claude/types";

const DEFAULT_ALLOWED_TOOLS = ["Read", "Grep", "Glob"];
export const DEFAULT_DISALLOWED_TOOLS = [
  "Bash(rm *)",
  "Bash(sudo *)",
  // The paid smoke check (docs/PLAYBOOKS.md), run by a person only. These catch the usual spellings, not every one.
  "Bash(npm run smoke:reviewer-schemas *)",
  "Bash(node *smoke-reviewer-schemas.mjs*)",
  "Bash(node *isolation-smoke.js*)",
  "Bash(bash *smoke-in-container.sh*)"
];

/** The only place a session's deny list is computed. The defaults are always kept: a custom list only adds to them. */
export function resolveDisallowedTools(custom: readonly string[] = []): string[] {
  return [...new Set([...DEFAULT_DISALLOWED_TOOLS, ...custom])];
}

interface SpawnFn {
  (
    command: string,
    args: readonly string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      stdio: "pipe";
      uid?: number;
      gid?: number;
    }
  ): ChildProcessWithoutNullStreams;
}

export class ClaudeSessionManager extends EventEmitter {
  private readonly options: ClaudeSessionOptions;
  private readonly authInfo: ClaudeRuntimeAuthInfo;
  private readonly spawnProcess: SpawnFn;

  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private started = false;
  private claudeSessionId?: string;

  constructor(options: ClaudeSessionOptions, authInfo: ClaudeRuntimeAuthInfo, spawnImpl?: SpawnFn) {
    super();
    this.options = options;
    this.authInfo = authInfo;
    this.spawnProcess = spawnImpl ?? (spawn as SpawnFn);
  }

  getClaudeSessionId(): string | undefined {
    return this.claudeSessionId;
  }

  isRunning(): boolean {
    return Boolean(this.child && !this.child.killed);
  }

  start(initialPrompt: string): void {
    if (this.started && this.child) {
      return;
    }

    const binary = this.options.claudeBinary || "claude";
    const args = this.buildArgs();
    // The caller's env is complete (withProjectEnv): merging process.env back in would hand the app's secrets
    // and runtime config to the project process.
    const env = this.options.env ?? process.env;

    this.child = this.spawnProcess(binary, args, {
      cwd: this.options.cwd,
      env,
      stdio: "pipe",
      uid: this.options.uid,
      gid: this.options.gid
    });
    this.started = true;

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string | Buffer) => {
      this.consumeStdoutChunk(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });

    // Writing to a process that already exited ends in an asynchronous EPIPE on stdin; without a listener it would crash the owner.
    this.child.stdin.on("error", (error: Error) => {
      this.emit("event", { type: "error", message: `Claude process stdin failed: ${error.message}`, raw: { stream: "stdin" } } satisfies ClaudeEvent);
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string | Buffer) => {
      const text = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
      if (!text) {
        return;
      }
      this.emit("event", {
        type: "error",
        message: text,
        raw: { stream: "stderr" }
      } satisfies ClaudeEvent);
    });

    this.child.on("error", (error) => {
      this.emit("error", error);
      this.emit("event", {
        type: "error",
        message: error.message,
        fatal: true,
        auth: this.authInfo
      } satisfies ClaudeEvent);
    });

    this.child.on("exit", (code, signal) => {
      this.child = null;
      this.started = false;
      const exitEvent: ClaudeEvent = {
        type: "exit",
        code,
        signal
      };
      this.emit("event", exitEvent);
      this.emit("exit", code, signal);
    });

    this.emit("event", {
      type: "init",
      claudeSessionId: this.claudeSessionId,
      auth: this.authInfo
    } satisfies ClaudeEvent);

    if (initialPrompt.trim()) {
      this.sendMessage(initialPrompt);
    }
  }

  sendMessage(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }

    this.writeStdin({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: trimmed }]
      }
    } satisfies ClaudeMessageInput);
  }

  respondToPermission(toolUseId: string, granted: boolean, message?: string): void {
    const payload: ClaudePermissionResponseInput = {
      type: "permission_response",
      tool_use_id: toolUseId,
      granted
    };
    const trimmedMessage = message?.trim();
    if (trimmedMessage) {
      payload.message = trimmedMessage;
    }
    this.writeStdin(payload);
  }

  /** Asks the CLI to stop the current turn (the control request the Claude SDK sends). The process keeps running. */
  interrupt(): void {
    this.writeStdin({
      type: "control_request",
      request_id: `rf-interrupt-${Date.now()}`,
      request: { subtype: "interrupt" }
    } as unknown as ClaudeMessageInput);
  }

  /**
   * Stops the process and waits until it has exited (SIGKILL after `graceMs`). Unlike destroy() the exit event still
   * reaches the listeners, so the owner can tell a requested stop from a crash.
   */
  stop(graceMs = 5000): Promise<void> {
    const child = this.child;
    if (!child) {
      this.started = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const killer = setTimeout(() => child.kill("SIGKILL"), graceMs);
      child.once("exit", () => {
        clearTimeout(killer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  destroy(): void {
    if (!this.child) {
      this.started = false;
      return;
    }

    this.child.removeAllListeners();
    this.child.stdout.removeAllListeners();
    this.child.stderr.removeAllListeners();
    this.child.kill("SIGTERM");
    this.child = null;
    this.started = false;
  }

  private writeStdin(payload: ClaudeMessageInput | ClaudePermissionResponseInput): void {
    if (!this.child || this.child.stdin.destroyed || !this.child.stdin.writable) {
      this.emit("event", {
        type: "error",
        message: "Claude process stdin is unavailable.",
        fatal: true
      } satisfies ClaudeEvent);
      return;
    }

    try {
      this.options.onStdinWrite?.(payload);
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown stdin write error";
      this.emit("event", {
        type: "error",
        message,
        fatal: true
      } satisfies ClaudeEvent);
    }
  }

  private buildArgs(): string[] {
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--permission-prompt-tool",
      "stdio",
      "--verbose",
      "--max-turns",
      String(this.options.maxTurns ?? 50)
    ];

    const allowedTools = this.options.allowedTools?.length ? this.options.allowedTools : DEFAULT_ALLOWED_TOOLS;
    const disallowedTools = resolveDisallowedTools(this.options.disallowedTools);

    if (allowedTools.length) {
      args.push("--allowedTools", allowedTools.join(","));
    }
    args.push("--disallowedTools", disallowedTools.join(","));
    if (this.options.permissionMode) {
      args.push("--permission-mode", this.options.permissionMode);
    }
    if (this.options.systemPrompt?.trim()) {
      args.push("--append-system-prompt", this.options.systemPrompt.trim());
    }
    if (this.options.model?.trim()) {
      args.push("--model", this.options.model.trim());
    }
    if (this.options.effort) {
      args.push("--effort", this.options.effort);
    }
    if (this.options.resumeSessionId?.trim()) {
      args.push("--resume", this.options.resumeSessionId.trim());
    }

    return args;
  }

  private consumeStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;

    while (true) {
      const newlineIndex = this.stdoutBuffer.indexOf("\n");
      if (newlineIndex === -1) {
        break;
      }

      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }

      this.options.onStdoutLine?.(line);
      this.parseLine(line);
    }
  }

  private parseLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emit("event", {
        type: "error",
        message: "Malformed JSON from Claude stream.",
        raw: { line }
      } satisfies ClaudeEvent);
      return;
    }

    if (!parsed || typeof parsed !== "object") {
      return;
    }

    this.normalizeRawEvent(parsed as Record<string, unknown>);
  }

  private normalizeRawEvent(raw: Record<string, unknown>): void {
    const type = raw.type;
    if (typeof type !== "string") {
      return;
    }

    if (type === "system" && raw.subtype === "init") {
      const sessionId = typeof raw.session_id === "string" ? raw.session_id : undefined;
      if (sessionId) {
        this.claudeSessionId = sessionId;
      }

      this.emit("event", {
        type: "init",
        claudeSessionId: sessionId,
        permissionMode: typeof raw.permission_mode === "string" ? raw.permission_mode : undefined,
        auth: this.authInfo,
        raw
      } satisfies ClaudeEvent);
      return;
    }

    if (type === "permission_request") {
      const toolUseId = typeof raw.tool_use_id === "string" ? raw.tool_use_id : "";
      const toolName = typeof raw.tool_name === "string" ? raw.tool_name : "unknown";
      if (!toolUseId) {
        return;
      }

      this.emit("event", {
        type: "permission_request",
        toolUseId,
        toolName,
        input: isObjectRecord(raw.input) ? raw.input : {},
        raw
      } satisfies ClaudeEvent);
      return;
    }

    if (type === "assistant") {
      const message = isObjectRecord(raw.message) ? raw.message : null;
      const emittedText = new Set<string>();
      const emitAssistantText = (value: unknown) => {
        if (typeof value !== "string") {
          return;
        }
        const text = value;
        if (!text || emittedText.has(text)) {
          return;
        }
        emittedText.add(text);
        this.emit("event", {
          type: "assistant_text",
          text,
          raw
        } satisfies ClaudeEvent);
      };

      // Some CLI versions surface deltas on assistant events outside message.content.
      emitAssistantText(raw.text);
      const rawDelta = isObjectRecord(raw.delta) ? raw.delta : null;
      emitAssistantText(rawDelta?.text);
      const messageDelta = isObjectRecord(message?.delta) ? message.delta : null;
      emitAssistantText(messageDelta?.text);

      const content = Array.isArray(message?.content)
        ? message.content
        : Array.isArray(raw.content)
          ? raw.content
          : [];
      for (const block of content) {
        if (!isObjectRecord(block) || typeof block.type !== "string") {
          continue;
        }

        if (block.type === "text" || block.type === "text_delta" || block.type === "output_text") {
          emitAssistantText(block.text);
          continue;
        }

        if (block.type === "tool_use") {
          const toolUseId = typeof block.id === "string" ? block.id : "";
          const name = typeof block.name === "string" ? block.name : "unknown";
          if (!toolUseId) {
            continue;
          }
          this.emit("event", {
            type: "tool_use",
            toolUseId,
            name,
            input: isObjectRecord(block.input) ? block.input : {},
            raw
          } satisfies ClaudeEvent);
        }
      }

      const contentBlock = isObjectRecord(raw.content_block) ? raw.content_block : null;
      if (contentBlock && typeof contentBlock.type === "string" && (contentBlock.type === "text" || contentBlock.type === "output_text")) {
        emitAssistantText(contentBlock.text);
      }
      const contentBlockDelta = isObjectRecord(raw.content_block_delta) ? raw.content_block_delta : null;
      const nestedDelta = isObjectRecord(contentBlockDelta?.delta) ? contentBlockDelta.delta : null;
      emitAssistantText(contentBlockDelta?.text);
      emitAssistantText(nestedDelta?.text);
      return;
    }

    if (type === "user") {
      const message = isObjectRecord(raw.message) ? raw.message : null;
      const content = Array.isArray(message?.content) ? message.content : [];
      for (const block of content) {
        if (!isObjectRecord(block) || block.type !== "tool_result") {
          continue;
        }

        this.emit("event", {
          type: "tool_result",
          toolUseId: typeof block.tool_use_id === "string" ? block.tool_use_id : undefined,
          content: block.content,
          raw
        } satisfies ClaudeEvent);
      }
      return;
    }

    if (type === "result") {
      const claudeSessionId = typeof raw.session_id === "string" ? raw.session_id : undefined;
      if (claudeSessionId) {
        this.claudeSessionId = claudeSessionId;
      }

      this.emit("event", {
        type: "result",
        subtype: typeof raw.subtype === "string" ? raw.subtype : undefined,
        result: typeof raw.result === "string" ? raw.result : undefined,
        totalCostUsd: typeof raw.total_cost_usd === "number" ? raw.total_cost_usd : undefined,
        claudeSessionId,
        raw
      } satisfies ClaudeEvent);
      return;
    }

    if (type === "error") {
      this.emit("event", {
        type: "error",
        message: typeof raw.message === "string" ? raw.message : "Claude process reported an error.",
        raw
      } satisfies ClaudeEvent);
    }
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
