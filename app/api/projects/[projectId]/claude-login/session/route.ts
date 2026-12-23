import { join } from "node:path";
import { NextResponse } from "next/server";

import { createOrReuseAuthTerminalSession } from "@/lib/claude/auth-terminal-store";
import { requireClaudeLoginApiAccess } from "@/lib/claude/claude-login-access";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { getSystemSettings } from "@/lib/mock-db";
import { makeProjectDirectory } from "@/lib/project-files";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";

const logger = getLogger("api.projects.claude-login.session");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  ensureApplicationRuntimeStarted();
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, {
    route: "/api/projects/[projectId]/claude-login/session",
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
    const payload = (await request.json().catch(() => ({}))) as { cols?: number; rows?: number; forceNew?: boolean };
    const settings = getSystemSettings();
    const cwd = join(settings.sourceCodeRoot, projectId, "repo");
    const identity = ensureProjectUnixIdentity(projectId);
    makeProjectDirectory(identity, cwd);

    const created = createOrReuseAuthTerminalSession({
      userId: access.user.id,
      projectId,
      uid: identity.uid,
      gid: identity.gid,
      cwd,
      env: withProjectEnv(projectId),
      forceNew: payload.forceNew === true,
      cols: payload.cols,
      rows: payload.rows
    });

    logRequestEnd(logger, requestLog, 200, {
      userId: access.user.id,
      terminalSessionId: created.session.terminalSessionId,
      forceNew: payload.forceNew === true,
      recovered: created.recovered
    });
    return NextResponse.json({
      terminalSessionId: created.session.terminalSessionId,
      pid: created.session.pid,
      status: created.session.status,
      recovered: created.recovered
    });
  } catch (error) {
    logRequestError(logger, requestLog, error, { userId: access.user.id, error: serializeError(error) });
    return NextResponse.json(
      { error: "terminal_start_failed", error_description: "Unable to start Claude login terminal session." },
      { status: 500 }
    );
  }
}
