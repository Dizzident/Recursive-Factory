import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";

import type { ClaudeAuthMode, ClaudeRuntimeAuthInfo } from "@/lib/claude/types";

interface ProbeOptions {
  claudeBinary?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  gid?: number;
  cwd?: string;
  timeoutMs?: number;
}

export interface ClaudeCliCommandDetails {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  errorCode?: string;
  stdout: string;
  stderr: string;
}

interface ParsedAuthStatus {
  loggedIn?: boolean;
  authMethod?: string;
  apiProvider?: string;
}

function parseAuthStatusJson(output: string): ParsedAuthStatus | undefined {
  const trimmed = output.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(trimmed) as {
      loggedIn?: unknown;
      authMethod?: unknown;
      apiProvider?: unknown;
    };
    return {
      loggedIn: typeof parsed.loggedIn === "boolean" ? parsed.loggedIn : undefined,
      authMethod: typeof parsed.authMethod === "string" ? parsed.authMethod : undefined,
      apiProvider: typeof parsed.apiProvider === "string" ? parsed.apiProvider : undefined
    };
  } catch {
    return undefined;
  }
}

function evaluateAuthStatusOutput(output: string): {
  authenticated: boolean;
  reason: string;
  parsed?: ParsedAuthStatus;
} {
  const normalized = output.toLowerCase();
  if (normalized.includes("logged in") || normalized.includes("authenticated") || normalized.includes("active account")) {
    return {
      authenticated: true,
      reason: "text_match"
    };
  }

  if (/"loggedin"\s*:\s*false/i.test(output)) {
    return {
      authenticated: false,
      reason: "json_loggedIn_false_pattern"
    };
  }

  const parsed = parseAuthStatusJson(output);
  if (parsed?.loggedIn === true) {
    return {
      authenticated: true,
      reason: "json_loggedIn_true",
      parsed
    };
  }
  if (parsed?.loggedIn === false) {
    return {
      authenticated: false,
      reason: "json_loggedIn_false",
      parsed
    };
  }
  if (typeof parsed?.authMethod === "string") {
    const method = parsed.authMethod.trim().toLowerCase();
    if (method && method !== "none") {
      return {
        authenticated: true,
        reason: "json_auth_method_non_none",
        parsed
      };
    }
    if (method === "none") {
      return {
        authenticated: false,
        reason: "json_auth_method_none",
        parsed
      };
    }
  }

  if (normalized.includes("not logged in") || normalized.includes("authmethod") && normalized.includes("none")) {
    return {
      authenticated: false,
      reason: "text_match_not_logged_in"
    };
  }

  if (/"loggedin"\s*:\s*true/i.test(output)) {
    return {
      authenticated: true,
      reason: "json_loggedIn_true_pattern"
    };
  }

  return {
    authenticated: false,
    reason: "unknown"
  };
}

function summarizeOutput(text: string): string {
  return text.trim().slice(0, 1200);
}

export interface ClaudeCliProbeDetails {
  authenticated: boolean;
  reason: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  errorCode?: string;
  stdout: string;
  stderr: string;
  parsed?: ParsedAuthStatus;
}

export async function runClaudeCliCommandDetailed(
  args: string[],
  options?: ProbeOptions
): Promise<ClaudeCliCommandDetails> {
  const binary = options?.claudeBinary || "claude";
  const timeoutMs = options?.timeoutMs ?? 4000;

  return new Promise<ClaudeCliCommandDetails>((resolve) => {
    execFile(
      binary,
      args,
      {
        env: options?.env,
        uid: options?.uid,
        gid: options?.gid,
        cwd: options?.cwd,
        timeout: timeoutMs,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const execError = error as ExecFileException | null;
        resolve({
          exitCode: typeof execError?.code === "number" ? execError.code : error ? null : 0,
          signal: execError?.signal ?? null,
          timedOut: Boolean(execError?.killed && execError?.signal === "SIGTERM"),
          errorCode: typeof execError?.code === "string" ? execError.code : undefined,
          stdout: summarizeOutput(stdout || ""),
          stderr: summarizeOutput(stderr || "")
        });
      }
    );
  });
}

export async function probeClaudeCliLoginDetailed(options?: ProbeOptions): Promise<ClaudeCliProbeDetails> {
  const command = await runClaudeCliCommandDetailed(["auth", "status"], options);
  const combined = `${command.stdout || ""}\n${command.stderr || ""}`;
  const evaluated = evaluateAuthStatusOutput(combined);

  return {
    authenticated: evaluated.authenticated,
    reason: evaluated.reason,
    exitCode: command.exitCode,
    signal: command.signal,
    timedOut: command.timedOut,
    errorCode: command.errorCode,
    stdout: command.stdout,
    stderr: command.stderr,
    parsed: evaluated.parsed
  };
}

export async function probeClaudeCliLogin(options?: ProbeOptions): Promise<boolean> {
  const details = await probeClaudeCliLoginDetailed(options);
  return details.authenticated;
}

export interface ResolveClaudeAuthResult {
  mode: ClaudeAuthMode;
  env: NodeJS.ProcessEnv;
  info: ClaudeRuntimeAuthInfo;
}

interface ResolveClaudeAuthOptions {
  claudeBinary?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  gid?: number;
  cwd?: string;
  probeCliLogin?: (options?: ProbeOptions) => Promise<boolean>;
}

export async function resolveClaudeRuntimeAuth(options?: ResolveClaudeAuthOptions): Promise<ResolveClaudeAuthResult> {
  // Probed as the project user: a provided env (withProjectEnv) is used as-is, never re-merged with the app's.
  const mergedEnv: NodeJS.ProcessEnv = { ...(options?.env ?? process.env) };

  const probe = options?.probeCliLogin ?? probeClaudeCliLogin;
  const hasCliLogin = await probe({
    claudeBinary: options?.claudeBinary,
    env: mergedEnv,
    uid: options?.uid,
    gid: options?.gid,
    cwd: options?.cwd
  });

  if (hasCliLogin) {
    return {
      mode: "cli_login",
      env: mergedEnv,
      info: {
        mode: "cli_login"
      }
    };
  }

  const apiKey = mergedEnv.ANTHROPIC_API_KEY?.trim();
  if (apiKey) {
    return {
      mode: "api_key",
      env: mergedEnv,
      info: {
        mode: "api_key",
        reason: "Using ANTHROPIC_API_KEY because CLI login was unavailable."
      }
    };
  }

  return {
    mode: "unavailable",
    env: mergedEnv,
    info: {
      mode: "unavailable",
      reason:
        "Claude CLI login is unavailable and ANTHROPIC_API_KEY is not configured. Sign the project in to Claude, or give the deployment a CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`)."
    }
  };
}
