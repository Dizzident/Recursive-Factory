import { NextResponse } from "next/server";

import { writeAuthTerminalInput } from "@/lib/claude/auth-terminal-store";
import { requireClaudeLoginApiAccess } from "@/lib/claude/claude-login-access";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";

const logger = getLogger("api.projects.claude-login.input");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  ensureApplicationRuntimeStarted();
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, {
    route: "/api/projects/[projectId]/claude-login/input",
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

  const payload = (await request.json().catch(() => ({}))) as { terminalSessionId?: string; data?: string };
  const terminalSessionId = payload.terminalSessionId?.trim() || "";
  const data = payload.data ?? "";

  if (!terminalSessionId || typeof data !== "string") {
    logRequestEnd(logger, requestLog, 400, { userId: access.user.id });
    return NextResponse.json(
      { error: "invalid_request", error_description: "terminalSessionId and data are required." },
      { status: 400 }
    );
  }

  const wrote = writeAuthTerminalInput({
    terminalSessionId,
    userId: access.user.id,
    projectId,
    data
  });
  if (!wrote) {
    logRequestEnd(logger, requestLog, 404, { userId: access.user.id, terminalSessionId });
    return NextResponse.json({ error: "not_found", error_description: "Terminal session not found." }, { status: 404 });
  }

  logRequestEnd(logger, requestLog, 200, { userId: access.user.id, terminalSessionId, inputBytes: data.length });
  return NextResponse.json({ ok: true });
}
