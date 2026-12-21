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
    }
  | {
      type: "exit";
      code: number | null;
      signal: NodeJS.Signals | null;
    }
  | {
      type: "heartbeat";
      at: string;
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
}
