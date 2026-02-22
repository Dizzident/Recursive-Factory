import { execFile } from "node:child_process";

import type { ClaudeAuthMode, ClaudeRuntimeAuthInfo } from "@/lib/claude/types";

interface ProbeOptions {
  claudeBinary?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function containsLoggedInText(output: string): boolean {
  const normalized = output.toLowerCase();
  return normalized.includes("logged in") || normalized.includes("authenticated") || normalized.includes("active account");
}

export async function probeClaudeCliLogin(options?: ProbeOptions): Promise<boolean> {
  const binary = options?.claudeBinary || "claude";
  const timeoutMs = options?.timeoutMs ?? 4000;

  return new Promise<boolean>((resolve) => {
    execFile(
      binary,
      ["auth", "status"],
      {
        env: options?.env,
        timeout: timeoutMs,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(true);
          return;
        }

        const combined = `${stdout || ""}\n${stderr || ""}`;
        resolve(containsLoggedInText(combined));
      }
    );
  });
}

export interface ResolveClaudeAuthResult {
  mode: ClaudeAuthMode;
  env: NodeJS.ProcessEnv;
  info: ClaudeRuntimeAuthInfo;
}

interface ResolveClaudeAuthOptions {
  claudeBinary?: string;
  env?: NodeJS.ProcessEnv;
  probeCliLogin?: (options?: ProbeOptions) => Promise<boolean>;
}

export async function resolveClaudeRuntimeAuth(options?: ResolveClaudeAuthOptions): Promise<ResolveClaudeAuthResult> {
  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options?.env || {})
  };

  const probe = options?.probeCliLogin ?? probeClaudeCliLogin;
  const hasCliLogin = await probe({
    claudeBinary: options?.claudeBinary,
    env: mergedEnv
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
      reason: "Claude CLI login is unavailable and ANTHROPIC_API_KEY is not configured."
    }
  };
}
