import { join } from "node:path";
import { NextResponse } from "next/server";

import { getAuthTerminalDebugState, getMostRecentAuthTerminalSessionId } from "@/lib/claude/auth-terminal-store";
import { resolveProjectClaudeOAuthTokenPath } from "@/lib/claude/oauth-token-store";
import { probeClaudeCliLoginDetailed, runClaudeCliCommandDetailed } from "@/lib/claude/auth-resolver";
import { requireClaudeLoginApiAccess } from "@/lib/claude/claude-login-access";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { getSystemSettings } from "@/lib/mock-db";
import { makeProjectDirectory, statProjectFiles } from "@/lib/project-files";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";

const logger = getLogger("api.projects.claude-login.debug");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface AuthFileStat {
  path: string;
  exists: boolean;
  sizeBytes?: number;
  modifiedAt?: string;
  mode?: string;
}

function collectAuthFileStats(identity: { homeDir: string; uid: number; gid: number }): AuthFileStat[] {
  const { homeDir } = identity;
  const candidates = [
    join(homeDir, ".claude.json"),
    join(homeDir, ".claude"),
    join(homeDir, ".claude", "debug"),
    join(homeDir, ".claude", "backups"),
    resolveProjectClaudeOAuthTokenPath(homeDir)
  ];
  // As the project user: the home can hold links.
  const found = statProjectFiles(identity, candidates);
  return candidates.map((path, index) => {
    const stats = found[index];
    if (!stats) {
      return { path, exists: false };
    }
    return {
      path,
      exists: true,
      sizeBytes: stats.size,
      modifiedAt: new Date(stats.mtimeMs).toISOString(),
      mode: stats.mode.toString(8)
    };
  });
}

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  ensureApplicationRuntimeStarted();
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, {
    route: "/api/projects/[projectId]/claude-login/debug",
    method: "GET",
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
    const query = new URL(request.url).searchParams;
    const terminalSessionId =
      query.get("terminalSessionId")?.trim() ||
      getMostRecentAuthTerminalSessionId({
        userId: access.user.id,
        projectId
      });

    const settings = getSystemSettings();
    const cwd = join(settings.sourceCodeRoot, projectId, "repo");
    const identity = ensureProjectUnixIdentity(projectId);
    makeProjectDirectory(identity, cwd);
    const projectEnv = withProjectEnv(projectId);
    const probe = await probeClaudeCliLoginDetailed({
      env: projectEnv,
      uid: identity.uid,
      gid: identity.gid,
      cwd
    });
    const cliVersion = await runClaudeCliCommandDetailed(["--version"], {
      env: projectEnv,
      uid: identity.uid,
      gid: identity.gid,
      cwd,
      timeoutMs: 3000
    });

    const terminalDebug = terminalSessionId
      ? getAuthTerminalDebugState({
          terminalSessionId,
          userId: access.user.id,
          projectId
        })
      : undefined;

    logRequestEnd(logger, requestLog, 200, {
      userId: access.user.id,
      terminalSessionId,
      probeAuthenticated: probe.authenticated,
      probeReason: probe.reason
    });
    return NextResponse.json({
      terminalSessionId,
      probe,
      terminal: terminalDebug
        ? {
            source: terminalDebug.source,
            session: terminalDebug.session,
            historyTail: terminalDebug.history.slice(-40),
            outputTail: terminalDebug.outputTail.slice(-25),
            metrics: terminalDebug.metrics
          }
        : null,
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
        claudeVersion: cliVersion.stdout || cliVersion.stderr || null,
        claudeVersionExitCode: cliVersion.exitCode,
        authFiles: collectAuthFileStats(identity)
      }
    });
  } catch (error) {
    logRequestError(logger, requestLog, error, { userId: access.user.id, error: serializeError(error) });
    return NextResponse.json(
      { error: "debug_failed", error_description: "Unable to collect Claude login debug details." },
      { status: 500 }
    );
  }
}
