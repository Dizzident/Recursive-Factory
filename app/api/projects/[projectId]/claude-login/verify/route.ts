import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { NextResponse } from "next/server";

import { getAuthTerminalDebugState } from "@/lib/claude/auth-terminal-store";
import { resolveProjectClaudeOAuthTokenPath } from "@/lib/claude/oauth-token-store";
import { probeClaudeCliLoginDetailed, runClaudeCliCommandDetailed } from "@/lib/claude/auth-resolver";
import { requireClaudeLoginApiAccess } from "@/lib/claude/claude-login-access";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { getSystemSettings } from "@/lib/mock-db";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";

const logger = getLogger("api.projects.claude-login.verify");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface AuthFileStat {
  path: string;
  exists: boolean;
  sizeBytes?: number;
  modifiedAt?: string;
  mode?: string;
}

function collectAuthFileStats(homeDir: string): AuthFileStat[] {
  const candidates = [
    join(homeDir, ".claude.json"),
    join(homeDir, ".claude"),
    join(homeDir, ".claude", "debug"),
    join(homeDir, ".claude", "backups"),
    resolveProjectClaudeOAuthTokenPath(homeDir)
  ];
  return candidates.map((path) => {
    if (!existsSync(path)) {
      return { path, exists: false };
    }
    const stats = statSync(path);
    return {
      path,
      exists: true,
      sizeBytes: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      mode: (stats.mode & 0o777).toString(8)
    };
  });
}

export async function POST(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  ensureApplicationRuntimeStarted();
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, {
    route: "/api/projects/[projectId]/claude-login/verify",
    method: "POST",
    projectId
  });

  const access = await requireClaudeLoginApiAccess({
    logger,
    requestLog,
    projectId
  });
  if ("response" in access) {
    return access.response;
  }

  try {
    const body = (await _request.json().catch(() => ({}))) as { terminalSessionId?: string };
    const terminalSessionId = body.terminalSessionId?.trim() || undefined;
    const settings = getSystemSettings();
    const cwd = join(settings.sourceCodeRoot, projectId, "repo");
    mkdirSync(cwd, { recursive: true });
    const identity = ensureProjectUnixIdentity(projectId);
    const projectEnv = withProjectEnv(projectId);
    const cliVersion = await runClaudeCliCommandDetailed(["--version"], {
      env: projectEnv,
      uid: identity.uid,
      gid: identity.gid,
      cwd,
      timeoutMs: 3000
    });
    const versionOutput = cliVersion.stdout || cliVersion.stderr;

    const probe = await probeClaudeCliLoginDetailed({
      env: projectEnv,
      uid: identity.uid,
      gid: identity.gid,
      cwd
    });

    if (!probe.authenticated) {
      const terminalDebug = terminalSessionId
        ? getAuthTerminalDebugState({
            terminalSessionId,
            userId: access.user.id,
            projectId
          })
        : undefined;
      logRequestEnd(logger, requestLog, 409, {
        userId: access.user.id,
        authenticated: false,
        probeReason: probe.reason,
        probeExitCode: probe.exitCode,
        terminalSessionId
      });
      return NextResponse.json(
        {
          error: "auth_incomplete",
          error_description: "Claude login is not yet active for this project user.",
          debug: {
            probe: {
              authenticated: probe.authenticated,
              reason: probe.reason,
              exitCode: probe.exitCode,
              signal: probe.signal,
              timedOut: probe.timedOut,
              errorCode: probe.errorCode,
              parsed: probe.parsed,
              stdout: probe.stdout,
              stderr: probe.stderr
            },
            terminal: terminalDebug
              ? {
                  source: terminalDebug.source,
                  session: terminalDebug.session,
                  historyTail: terminalDebug.history.slice(-25),
                  outputTail: terminalDebug.outputTail.slice(-20),
                  metrics: terminalDebug.metrics
                }
              : undefined,
            runtime: {
              identity: {
                username: identity.username,
                uid: identity.uid,
                gid: identity.gid,
                homeDir: identity.homeDir
              },
              env: {
                HOME: projectEnv.HOME,
                USER: projectEnv.USER,
                LOGNAME: projectEnv.LOGNAME,
                envHasOAuthToken: Boolean(projectEnv.CLAUDE_CODE_OAUTH_TOKEN)
              },
              claudeVersion: versionOutput || null,
              claudeVersionExitCode: cliVersion.exitCode,
              authFiles: collectAuthFileStats(identity.homeDir)
            }
          }
        },
        { status: 409 }
      );
    }

    logRequestEnd(logger, requestLog, 200, {
      userId: access.user.id,
      authenticated: true,
      probeReason: probe.reason,
      probeExitCode: probe.exitCode
    });
    return NextResponse.json({
      authenticated: true,
      debug: {
        probe: {
          reason: probe.reason,
          exitCode: probe.exitCode
        }
      }
    });
  } catch (error) {
    logRequestError(logger, requestLog, error, { userId: access.user.id, error: serializeError(error) });
    return NextResponse.json(
      { error: "verify_failed", error_description: "Unable to verify Claude authentication status." },
      { status: 500 }
    );
  }
}
