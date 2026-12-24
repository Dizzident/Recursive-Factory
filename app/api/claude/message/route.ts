import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { HostRequestError, HostUnreachable, ProtocolMismatch } from "@/lib/agent-host/client";
import { ensureLinkForRow } from "@/lib/agent-host/links";
import { deliverPermissionAnswer } from "@/lib/claude/permission-requests";
import { getRuntimeSessionById } from "@/lib/claude/runtime-session-repo";
import { touchRuntimeSessionActivity } from "@/lib/claude/runtime-session-service";
import { getSessionById, hasProjectAccess } from "@/lib/mock-db";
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

  const runtimeSession = getRuntimeSessionById(runtimeSessionId);
  if (!runtimeSession) {
    logRequestEnd(logger, requestLog, 404, { userId: user.id, runtimeSessionId, reason: "session_not_found" });
    return NextResponse.json({ error: "session_not_found", error_description: "Runtime session not found." }, { status: 404 });
  }
  if (runtimeSession.status === "expired") {
    logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: "session_expired" });
    return NextResponse.json(
      { error: "session_expired", error_description: "Runtime session expired due to inactivity." },
      { status: 409 }
    );
  }

  if (runtimeSession.userId !== user.id) {
    logRequestEnd(logger, requestLog, 403, { userId: user.id, runtimeSessionId, reason: "ownership_mismatch" });
    return NextResponse.json({ error: "forbidden", error_description: "Session ownership mismatch." }, { status: 403 });
  }

  if (!hasProjectAccess(user.id, runtimeSession.projectId)) {
    logRequestEnd(logger, requestLog, 403, { userId: user.id, runtimeSessionId, reason: "project_access_denied" });
    return NextResponse.json({ error: "forbidden", error_description: "Project access denied." }, { status: 403 });
  }

  if (getSessionById(runtimeSession.appSessionId)?.closedReason) {
    logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: "closed_plan" });
    return NextResponse.json({ error: "session_closed", error_description: "The app closed this plan before it started; nothing can be sent to it." }, { status: 409 });
  }

  if (!runtimeSession.hostOwned) {
    logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: "session_detached" });
    return NextResponse.json(
      { error: "session_detached_reconnect_required", error_description: "Runtime session is detached. Reconnect stream first." },
      { status: 409 }
    );
  }

  // The conversation's process lives in the agent host; this server only relays. After a restart of this server the
  // link is created on demand and continues from the stored event cursor.
  const link = ensureLinkForRow(runtimeSession);
  const failure = (error: unknown) => {
    if (error instanceof HostUnreachable || error instanceof ProtocolMismatch) {
      logRequestEnd(logger, requestLog, 503, { userId: user.id, runtimeSessionId, reason: "agent_host_unreachable" });
      return NextResponse.json(
        {
          error: error instanceof ProtocolMismatch ? "agent_host_protocol_mismatch" : "agent_host_unreachable",
          error_description: `${error.message} Nothing was lost: try again in a moment.`
        },
        { status: 503 }
      );
    }
    if (error instanceof HostRequestError) {
      const draining = error.hostCode === "draining";
      logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: error.hostCode });
      return NextResponse.json(
        {
          error: draining ? "agent_host_draining" : error.hostCode === "not_running" || error.hostCode === "not_found" ? "session_inactive" : error.hostCode,
          error_description: draining ? "The agent host is being updated; the conversation resumes on its own. Send the message after it resumes." : error.message
        },
        { status: 409 }
      );
    }
    throw error;
  };

  if (action === "message") {
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      logRequestEnd(logger, requestLog, 400, { userId: user.id, runtimeSessionId, reason: "missing_text" });
      return NextResponse.json({ error: "invalid_request", error_description: "text is required for action=message." }, { status: 400 });
    }

    try {
      await link.sendMessage(text);
    } catch (error) {
      return failure(error);
    }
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

  try {
    if ((await deliverPermissionAnswer(runtimeSession, toolUseId, granted, message)) === "taken") {
      logRequestEnd(logger, requestLog, 409, { userId: user.id, runtimeSessionId, reason: "permission_already_answered" });
      return NextResponse.json(
        { error: "permission_already_answered", error_description: "This permission request was already answered." },
        { status: 409 }
      );
    }
  } catch (error) {
    return failure(error);
  }
  touchRuntimeSessionActivity(runtimeSessionId);
  logRequestEnd(logger, requestLog, 200, { userId: user.id, runtimeSessionId, action, toolUseId, granted });
  return NextResponse.json({ ok: true });
}
