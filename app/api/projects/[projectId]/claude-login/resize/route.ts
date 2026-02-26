import { NextResponse } from "next/server";

import { resizeAuthTerminal } from "@/lib/claude/auth-terminal-store";
import { requireClaudeLoginApiAccess } from "@/lib/claude/claude-login-access";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";

const logger = getLogger("api.projects.claude-login.resize");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  ensureApplicationRuntimeStarted();
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, {
    route: "/api/projects/[projectId]/claude-login/resize",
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

  const payload = (await request.json().catch(() => ({}))) as { terminalSessionId?: string; cols?: number; rows?: number };
  const terminalSessionId = payload.terminalSessionId?.trim() || "";
  const cols = Number(payload.cols);
  const rows = Number(payload.rows);

  if (!terminalSessionId || !Number.isFinite(cols) || !Number.isFinite(rows)) {
    logRequestEnd(logger, requestLog, 400, { userId: access.user.id });
    return NextResponse.json(
      { error: "invalid_request", error_description: "terminalSessionId, cols, and rows are required." },
      { status: 400 }
    );
  }

  const resized = resizeAuthTerminal({
    terminalSessionId,
    userId: access.user.id,
    projectId,
    cols,
    rows
  });
  if (!resized) {
    logRequestEnd(logger, requestLog, 404, { userId: access.user.id, terminalSessionId });
    return NextResponse.json({ error: "not_found", error_description: "Terminal session not found." }, { status: 404 });
  }

  logRequestEnd(logger, requestLog, 200, { userId: access.user.id, terminalSessionId, cols, rows });
  return NextResponse.json({ ok: true });
}
