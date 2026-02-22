import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { clearPermissionRequest, getClaudeRuntimeSession, touchClaudeRuntimeSession } from "@/lib/claude/session-store";
import { hasProjectAccess, transitionSessionStatus } from "@/lib/mock-db";

interface MessageBody {
  runtimeSessionId?: unknown;
  action?: unknown;
  text?: unknown;
  toolUseId?: unknown;
  granted?: unknown;
  message?: unknown;
}

export const runtime = "nodejs";

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  let body: MessageBody;
  try {
    body = (await request.json()) as MessageBody;
  } catch {
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const runtimeSessionId = typeof body.runtimeSessionId === "string" ? body.runtimeSessionId.trim() : "";
  const action = typeof body.action === "string" ? body.action.trim() : "";

  if (!runtimeSessionId || (action !== "message" && action !== "permission_response")) {
    return NextResponse.json(
      {
        error: "invalid_request",
        error_description: "runtimeSessionId is required and action must be message or permission_response."
      },
      { status: 400 }
    );
  }

  const runtimeSession = getClaudeRuntimeSession(runtimeSessionId);
  if (!runtimeSession) {
    return NextResponse.json({ error: "session_not_found", error_description: "Runtime session not found." }, { status: 404 });
  }

  if (runtimeSession.userId !== user.id) {
    return NextResponse.json({ error: "forbidden", error_description: "Session ownership mismatch." }, { status: 403 });
  }

  if (!hasProjectAccess(user.id, runtimeSession.projectId)) {
    return NextResponse.json({ error: "forbidden", error_description: "Project access denied." }, { status: 403 });
  }

  if (action === "message") {
    if (!runtimeSession.manager.isRunning()) {
      return NextResponse.json(
        { error: "session_inactive", error_description: "Claude runtime is no longer running for this session." },
        { status: 409 }
      );
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      return NextResponse.json({ error: "invalid_request", error_description: "text is required for action=message." }, { status: 400 });
    }

    runtimeSession.manager.sendMessage(text);
    transitionSessionStatus(runtimeSession.appSessionId, "executing");
    touchClaudeRuntimeSession(runtimeSessionId);
    return NextResponse.json({ ok: true });
  }

  const toolUseId = typeof body.toolUseId === "string" ? body.toolUseId.trim() : "";
  const granted = typeof body.granted === "boolean" ? body.granted : null;
  const message = typeof body.message === "string" ? body.message.trim() : undefined;

  if (!toolUseId || granted === null) {
    return NextResponse.json(
      {
        error: "invalid_request",
        error_description: "toolUseId and granted(boolean) are required for action=permission_response."
      },
      { status: 400 }
    );
  }

  if (!runtimeSession.manager.isRunning()) {
    return NextResponse.json(
      { error: "session_inactive", error_description: "Claude runtime is no longer running for this session." },
      { status: 409 }
    );
  }

  runtimeSession.manager.respondToPermission(toolUseId, granted, message);
  clearPermissionRequest(runtimeSessionId, toolUseId);
  touchClaudeRuntimeSession(runtimeSessionId);
  return NextResponse.json({ ok: true });
}
