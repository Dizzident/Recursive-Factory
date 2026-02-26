import { NextResponse } from "next/server";

import { getAuthTerminalSession, subscribeToAuthTerminal, type AuthTerminalEvent } from "@/lib/claude/auth-terminal-store";
import { requireClaudeLoginApiAccess } from "@/lib/claude/claude-login-access";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";

const logger = getLogger("api.projects.claude-login.stream");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function sseHeaders(): HeadersInit {
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive"
  };
}

function encodeEvent(event: AuthTerminalEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  ensureApplicationRuntimeStarted();
  const { projectId } = await context.params;
  const terminalSessionId = new URL(request.url).searchParams.get("terminalSessionId")?.trim() || "";
  const requestLog = logRequestStart(logger, {
    route: "/api/projects/[projectId]/claude-login/stream",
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

  if (!terminalSessionId) {
    logRequestEnd(logger, requestLog, 400, { userId: access.user.id });
    return NextResponse.json({ error: "invalid_request", error_description: "terminalSessionId is required." }, { status: 400 });
  }

  const session = getAuthTerminalSession({
    terminalSessionId,
    userId: access.user.id,
    projectId
  });
  if (!session) {
    logRequestEnd(logger, requestLog, 404, { userId: access.user.id, terminalSessionId });
    return NextResponse.json({ error: "not_found", error_description: "Terminal session not found." }, { status: 404 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const subscription = subscribeToAuthTerminal(
        {
          terminalSessionId,
          userId: access.user.id,
          projectId
        },
        (event) => {
          try {
            controller.enqueue(encoder.encode(encodeEvent(event)));
          } catch {
            // no-op if stream already closed
          }
        }
      );

      if (!subscription) {
        controller.enqueue(
          encoder.encode(encodeEvent({ type: "status", status: "error", message: "Terminal session is unavailable." }))
        );
        controller.close();
        logRequestEnd(logger, requestLog, 404, { userId: access.user.id, terminalSessionId, stream: "missing" });
        return;
      }

      for (const chunk of subscription.replay) {
        controller.enqueue(
          encoder.encode(
            encodeEvent({
              type: "output",
              data: chunk
            })
          )
        );
      }

      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(
            encoder.encode(
              encodeEvent({
                type: "status",
                status: session.status
              })
            )
          );
        } catch {
          // no-op
        }
      }, 15000);

      const cleanup = () => {
        clearInterval(heartbeat);
        subscription.unsubscribe();
      };

      request.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // no-op
        }
        logRequestEnd(logger, requestLog, 499, { userId: access.user.id, terminalSessionId, aborted: true });
      });
    },
    cancel(reason) {
      logRequestError(logger, requestLog, reason, { userId: access.user.id, terminalSessionId, stream: "cancel" });
    }
  });

  logRequestEnd(logger, requestLog, 200, { userId: access.user.id, terminalSessionId, stream: "opened" });
  return new Response(stream, {
    headers: sseHeaders()
  });
}
