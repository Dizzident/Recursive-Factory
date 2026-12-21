import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { getRuntimeSessionById } from "@/lib/claude/runtime-session-repo";
import {
  clearPermissionRequestForRuntime,
  getRuntimeSessionForMessage,
  touchRuntimeSessionActivity
} from "@/lib/claude/runtime-session-service";
import { hasProjectAccess } from "@/lib/mock-db";
import { transitionSession } from "@/lib/session-lifecycle";

interface MessageBody {
  runtimeSessionId?: unknown;
  action?: unknown;
  text?: unknown;
  toolUseId?: unknown;
  granted?: unknown;
  message?: unknown;
}

export const runtime = "nodejs";
const logger = getLogger("api.claude.message");

export async function POST(request: Request) {
  const requestLog = logRequestStart(logger, {
    route: "/api/claude/message",
    method: "POST"
  });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  let body: MessageBody;
  try {
    body = (await request.json()) as MessageBody;
  } catch {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_json" });
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const runtimeSessionId = typeof body.runtimeSessionId === "string" ? body.runtimeSessionId.trim() : "";
  const action = typeof body.action === "string" ? body.action.trim() : "";

  if (!runtimeSessionId || (action !== "message" && action !== "permission_response")) {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, runtimeSessionId, action, reason: "invalid_request" });
    return NextResponse.json(
      {
        error: "invalid_request",
        error_description: "runtimeSessionId is required and action must be message or permission_response."
      },
      { status: 400 }
    );
  }

  const runtimeSession = getRuntimeSessionForMessage(runtimeSessionId);
  if (!runtimeSession) {
    const persisted = getRuntimeSessionById(runtimeSessionId);
    if (persisted?.status === "expired") {
      logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: "session_expired" });
      return NextResponse.json(
        { error: "session_expired", error_description: "Runtime session expired due to inactivity." },
        { status: 409 }
      );
    }
    if (persisted?.status === "detached") {
      logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: "session_detached" });
      return NextResponse.json(
        { error: "session_detached_reconnect_required", error_description: "Runtime session is detached. Reconnect stream first." },
        { status: 409 }
      );
    }
    logRequestEnd(logger, requestLog, 404, { userId: user.id, runtimeSessionId, reason: "session_not_found" });
    return NextResponse.json({ error: "session_not_found", error_description: "Runtime session not found." }, { status: 404 });
  }

  if (runtimeSession.userId !== user.id) {
    logRequestEnd(logger, requestLog, 403, { userId: user.id, runtimeSessionId, reason: "ownership_mismatch" });
    return NextResponse.json({ error: "forbidden", error_description: "Session ownership mismatch." }, { status: 403 });
  }

  if (!hasProjectAccess(user.id, runtimeSession.projectId)) {
    logRequestEnd(logger, requestLog, 403, { userId: user.id, runtimeSessionId, reason: "project_access_denied" });
    return NextResponse.json({ error: "forbidden", error_description: "Project access denied." }, { status: 403 });
  }

  if (action === "message") {
    if (!runtimeSession.manager.isRunning()) {
      logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: "session_inactive" });
      return NextResponse.json(
        { error: "session_inactive", error_description: "Claude runtime is no longer running for this session." },
        { status: 409 }
      );
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      logRequestEnd(logger, requestLog, 400, { userId: user.id, runtimeSessionId, reason: "missing_text" });
      return NextResponse.json({ error: "invalid_request", error_description: "text is required for action=message." }, { status: 400 });
    }

    runtimeSession.manager.sendMessage(text);
    transitionSession(runtimeSession.appSessionId, "executing");
    touchRuntimeSessionActivity(runtimeSessionId);
    logRequestEnd(logger, requestLog, 200, { userId: user.id, runtimeSessionId, action });
    return NextResponse.json({ ok: true });
  }

  const toolUseId = typeof body.toolUseId === "string" ? body.toolUseId.trim() : "";
  const granted = typeof body.granted === "boolean" ? body.granted : null;
  const message = typeof body.message === "string" ? body.message.trim() : undefined;

  if (!toolUseId || granted === null) {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, runtimeSessionId, reason: "invalid_permission_request" });
    return NextResponse.json(
      {
        error: "invalid_request",
        error_description: "toolUseId and granted(boolean) are required for action=permission_response."
      },
      { status: 400 }
    );
  }

  if (!runtimeSession.manager.isRunning()) {
    logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: "session_inactive" });
    return NextResponse.json(
      { error: "session_inactive", error_description: "Claude runtime is no longer running for this session." },
      { status: 409 }
    );
  }

  runtimeSession.manager.respondToPermission(toolUseId, granted, message);
  clearPermissionRequestForRuntime(runtimeSessionId, toolUseId);
  touchRuntimeSessionActivity(runtimeSessionId);
  logRequestEnd(logger, requestLog, 200, { userId: user.id, runtimeSessionId, action, toolUseId, granted });
  return NextResponse.json({ ok: true });
}
