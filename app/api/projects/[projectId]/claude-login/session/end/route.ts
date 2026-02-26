import { NextResponse } from "next/server";

import { endAuthTerminalSession } from "@/lib/claude/auth-terminal-store";
import { requireClaudeLoginApiAccess } from "@/lib/claude/claude-login-access";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";

const logger = getLogger("api.projects.claude-login.session.end");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  ensureApplicationRuntimeStarted();
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, {
    route: "/api/projects/[projectId]/claude-login/session/end",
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

  const payload = (await request.json().catch(() => ({}))) as { terminalSessionId?: string };
  const terminalSessionId = payload.terminalSessionId?.trim() || "";
  if (!terminalSessionId) {
    logRequestEnd(logger, requestLog, 400, { userId: access.user.id });
    return NextResponse.json({ error: "invalid_request", error_description: "terminalSessionId is required." }, { status: 400 });
  }

  const ended = endAuthTerminalSession({
    terminalSessionId,
    userId: access.user.id,
    projectId
  });
  if (!ended) {
    logRequestEnd(logger, requestLog, 404, { userId: access.user.id, terminalSessionId });
    return NextResponse.json({ error: "not_found", error_description: "Terminal session not found." }, { status: 404 });
  }

  logRequestEnd(logger, requestLog, 200, { userId: access.user.id, terminalSessionId });
  return NextResponse.json({ ok: true });
}
