import type { PlaybookEffort } from "@/lib/types";

export type ClaudeAuthMode = "cli_login" | "api_key" | "unavailable";

export interface ClaudeRuntimeAuthInfo {
  mode: ClaudeAuthMode;
  reason?: string;
}

export interface ClaudeSessionOptions {
  cwd: string;
  uid?: number;
  gid?: number;
  allowedTools?: string[];
  disallowedTools?: string[];
  systemPrompt?: string;
  maxTurns?: number;
  /** Claude Code --permission-mode; prompts the mode does not settle still go to the permission prompt tool. */
  permissionMode?: "auto" | "manual";
  resumeSessionId?: string;
  env?: NodeJS.ProcessEnv;
  claudeBinary?: string;
  /** `claude --model`. Absent: no flag, so Claude Code's own default. */
  model?: string;
  /** `claude --effort`. */
  effort?: PlaybookEffort;
  onStdinWrite?: (payload: ClaudeMessageInput | ClaudePermissionResponseInput) => void;
  onStdoutLine?: (line: string) => void;
}

export interface ClaudePermissionRequest {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export type ClaudeEvent =
  | {
      type: "init";
      claudeSessionId?: string;
      permissionMode?: string;
      auth: ClaudeRuntimeAuthInfo;
      raw?: Record<string, unknown>;
    }
  | {
      type: "assistant_text";
      text: string;
      raw?: Record<string, unknown>;
    }
  | {
      type: "tool_use";
      toolUseId: string;
      name: string;
      input: Record<string, unknown>;
      raw?: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      toolUseId?: string;
      content?: unknown;
      raw?: Record<string, unknown>;
    }
  | {
      type: "permission_request";
      toolUseId: string;
      toolName: string;
      input: Record<string, unknown>;
      raw?: Record<string, unknown>;
    }
  | {
      type: "result";
      subtype?: string;
      result?: string;
      totalCostUsd?: number;
      claudeSessionId?: string;
      raw?: Record<string, unknown>;
    }
  | {
      type: "error";
      message: string;
      fatal?: boolean;
      raw?: Record<string, unknown>;
      auth?: ClaudeRuntimeAuthInfo;
      /** Set when the app could not reach the agent host (the conversation itself is not affected). */
      code?: "agent_host_unreachable" | "agent_host_protocol_mismatch";
    }
  | {
      type: "exit";
      code: number | null;
      signal: NodeJS.Signals | null;
    }
  | {
      type: "heartbeat";
      at: string;
    }
  | {
      /** A message the user (or the app, for example a continuation after a pause) sent into the conversation. */
      type: "user_message";
      text: string;
      /** The execution prompt: logged, but not shown in the conversation. */
      hidden?: boolean;
    }
  | {
      /** Something the agent host did to the conversation (paused, resumed, process lost). Not output of Claude. */
      type: "notice";
      code: "paused" | "resumed" | "host_restarted" | "interrupted" | "stopped";
      message: string;
    };

export interface ClaudeMessageInput {
  type: "user";
  message: {
    role: "user";
    content: Array<{ type: "text"; text: string }>;
  };
}

export interface ClaudePermissionResponseInput {
  type: "permission_response";
  tool_use_id: string;
  granted: boolean;
  message?: string;
}

export interface ClaudeSseFrame {
  runtimeSessionId: string;
  appSessionId: string;
  projectId: string;
  event: ClaudeEvent;
  recovered?: boolean;
  /** Position of the event in the conversation log; a reconnecting browser asks to continue after it. */
  offset?: number;
  /** Last frame of the stream (the conversation ended or cannot continue): the browser must not reconnect. */
  final?: boolean;
  /**
   * First frame of a stream that starts at the latest events (`?tail=N`), on a heartbeat: what the header needs from
   * the part of the conversation that is not replayed.
   */
  history?: {
    startOffset: number;
    claudeSessionId: string | null;
    totalCostUsd: number | null;
    authMode: "subscription" | "api key";
  };
}
