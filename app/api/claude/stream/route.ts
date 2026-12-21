import { mkdirSync } from "node:fs";

import { getSessionUser } from "@/lib/auth";
import { resolveClaudeRuntimeAuth } from "@/lib/claude/auth-resolver";
import { ClaudeSessionManager } from "@/lib/claude/claude-session";
import { initialExecutionPrompt } from "@/lib/claude/session-plan";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { attachRuntimeRecorder } from "@/lib/claude/runtime-recorder";
import {
  ensureRuntimeSession,
  findLiveRuntimeTabForAppSession,
  markRuntimeSessionStarted,
  markRuntimeSessionStopped,
  persistStdinPayload,
  persistStdoutLine,
  touchRuntimeSessionActivity
} from "@/lib/claude/runtime-session-service";
import type { ClaudeEvent, ClaudeSseFrame } from "@/lib/claude/types";
import {
  getSessionById,
  getSystemSettings,
  hasProjectAccess,
  updateSessionClaudeRuntime
} from "@/lib/mock-db";
import { prepareSessionWorkspace } from "@/lib/session-workspace";
import { transitionSession } from "@/lib/session-lifecycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const logger = getLogger("api.claude.stream");

function buildSseFrame(payload: ClaudeSseFrame): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function sseHeaders(): HeadersInit {
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive"
  };
}

function buildSingleEventStream(payload: ClaudeSseFrame): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(buildSseFrame(payload)));
      controller.close();
    }
  });

  return new Response(stream, { headers: sseHeaders() });
}

// Each tool call is a turn: 50 stopped real features partway (the first self-hosted feature needed far more).
const EXECUTION_MAX_TURNS = 300;

export async function GET(request: Request) {
  ensureApplicationRuntimeStarted();
  const url = new URL(request.url);
  const projectId = url.searchParams.get("projectId")?.trim() || "";
  const appSessionId = url.searchParams.get("sessionId")?.trim() || "";
  const requestLog = logRequestStart(logger, {
    route: "/api/claude/stream",
    method: "GET",
    projectId,
    sessionId: appSessionId
  });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return new Response(JSON.stringify({ error: "unauthorized", error_description: "Login is required." }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }
  const requestedTabId = url.searchParams.get("tabId")?.trim() || "";
  // Attach to the session's live process (maybe started by the autopilot) rather than starting a second one.
  const tabId = (requestedTabId && findLiveRuntimeTabForAppSession(appSessionId, user.id)) || requestedTabId;
  const scopedRequestLogger = logger.withRequestContext({
    requestId: requestLog.requestId,
    userId: user.id,
    projectId,
    sessionId: appSessionId
  });

  if (!projectId || !appSessionId || !tabId) {
    logRequestEnd(logger, requestLog, 400, { userId: user.id });
    return new Response(JSON.stringify({ error: "invalid_request", error_description: "projectId, sessionId, and tabId are required." }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  if (!hasProjectAccess(user.id, projectId)) {
    logRequestEnd(logger, requestLog, 403, { userId: user.id });
    return new Response(JSON.stringify({ error: "forbidden", error_description: "Project access denied." }), {
      status: 403,
      headers: { "Content-Type": "application/json" }
    });
  }

  const appSession = getSessionById(appSessionId);
  if (!appSession || appSession.projectId !== projectId) {
    logRequestEnd(logger, requestLog, 404, { userId: user.id });
    return new Response(JSON.stringify({ error: "not_found", error_description: "Session not found." }), {
      status: 404,
      headers: { "Content-Type": "application/json" }
    });
  }

  if (appSession.userId !== user.id) {
    logRequestEnd(logger, requestLog, 403, { userId: user.id });
    return new Response(JSON.stringify({ error: "forbidden", error_description: "Session ownership mismatch." }), {
      status: 403,
      headers: { "Content-Type": "application/json" }
    });
  }

  const settings = getSystemSettings();
  // Each session works in its own git worktree (created on the first start, reused afterwards).
  const workspace = await prepareSessionWorkspace(appSessionId);
  if (!workspace.ok) {
    scopedRequestLogger.error("workspace unavailable", { userId: user.id, projectId, appSessionId, reason: workspace.reason });
    logRequestEnd(logger, requestLog, 200, { userId: user.id, streamEvent: "fatal_workspace_unavailable" });
    return buildSingleEventStream({
      runtimeSessionId: "",
      appSessionId,
      projectId,
      event: { type: "error", message: workspace.reason, fatal: true }
    });
  }
  const workingDirectory = workspace.cwd;
  const projectIdentity = ensureProjectUnixIdentity(projectId);
  mkdirSync(workingDirectory, { recursive: true });
  const auth = await resolveClaudeRuntimeAuth({
    env: withProjectEnv(projectId),
    uid: projectIdentity.uid,
    gid: projectIdentity.gid,
    cwd: workingDirectory
  });
  if (auth.mode === "unavailable") {
    scopedRequestLogger.error("auth unavailable", {
      userId: user.id,
      projectId,
      appSessionId,
      reason: auth.info.reason || "Claude authentication is unavailable."
    });
    logRequestEnd(logger, requestLog, 200, { userId: user.id, streamEvent: "fatal_auth_unavailable" });
    return buildSingleEventStream({
      runtimeSessionId: "",
      appSessionId,
      projectId,
      event: {
        type: "error",
        message: auth.info.reason || "Claude authentication is unavailable.",
        fatal: true,
        auth: auth.info
      }
    });
  }

  const runtimeSession = ensureRuntimeSession({
    userId: user.id,
    projectId,
    appSessionId,
    tabId,
    storagePath: settings.runtimeDataRoot,
    cwd: workingDirectory,
    auth: auth.info,
    createManager: ({ resumeSessionId }) =>
      new ClaudeSessionManager(
        {
          cwd: workingDirectory,
          uid: projectIdentity.uid,
          gid: projectIdentity.gid,
          env: withProjectEnv(projectId, auth.env),
          maxTurns: EXECUTION_MAX_TURNS,
          permissionMode: settings.sessionPermissionMode,
          resumeSessionId: resumeSessionId || appSession.claudeSessionId,
          onStdinWrite: (payload) => {
            persistStdinPayload(runtimeSession.runtimeSessionId, payload as unknown as Record<string, unknown>);
          },
          onStdoutLine: (line) => {
            persistStdoutLine(runtimeSession.runtimeSessionId, line);
          }
        },
        auth.info
      )
  });

  updateSessionClaudeRuntime({
    sessionId: appSessionId,
    runtimeSessionId: runtimeSession.runtimeSessionId,
    authMode: runtimeSession.auth.mode
  });

  attachRuntimeRecorder({ manager: runtimeSession.manager, runtimeSessionId: runtimeSession.runtimeSessionId, appSessionId, projectId });

  if (!runtimeSession.started) {
    markRuntimeSessionStarted(runtimeSession.runtimeSessionId);
    if (appSession.status !== "completed" && appSession.status !== "failed") {
      transitionSession(appSessionId, "executing");
    }
    const initialPrompt = initialExecutionPrompt(getSessionById(appSessionId) ?? appSession, runtimeSession.claudeSessionId);
    runtimeSession.manager.start(initialPrompt);
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const closeStream = () => {
        if (closed) {
          return;
        }
        closed = true;
        controller.close();
      };

      const emit = (event: ClaudeEvent) => {
        if (closed) {
          return;
        }
        // Recording (event log, conversation id, cost, turn state) is done by the runtime recorder on the manager.
        touchRuntimeSessionActivity(runtimeSession.runtimeSessionId);

        const frame: ClaudeSseFrame = {
          runtimeSessionId: runtimeSession.runtimeSessionId,
          appSessionId,
          projectId,
          event,
          recovered: runtimeSession.recovered || undefined
        };
        controller.enqueue(encoder.encode(buildSseFrame(frame)));
      };

      const onEvent = (event: ClaudeEvent) => {
        emit(event);
      };
      const onError = (error: unknown) => {
        const message = error instanceof Error ? error.message : "Claude runtime failed.";
        scopedRequestLogger.error("runtime manager error", {
          runtimeSessionId: runtimeSession.runtimeSessionId,
          projectId,
          appSessionId,
          error: serializeError(error),
          message
        });
        logRequestError(logger, requestLog, error, { userId: user.id, runtimeSessionId: runtimeSession.runtimeSessionId });
        emit({
          type: "error",
          message,
          fatal: true,
          auth: runtimeSession.auth
        });
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        markRuntimeSessionStopped(runtimeSession.runtimeSessionId);
        logRequestEnd(logger, requestLog, 200, {
          userId: user.id,
          runtimeSessionId: runtimeSession.runtimeSessionId,
          exitCode: code,
          signal
        });
        emit({ type: "exit", code, signal });
        closeStream();
      };

      runtimeSession.manager.on("event", onEvent);
      runtimeSession.manager.on("error", onError);
      runtimeSession.manager.on("exit", onExit);

      const heartbeatTimer = setInterval(() => {
        emit({
          type: "heartbeat",
          at: new Date().toISOString()
        });
      }, 15000);

      const cleanup = () => {
        clearInterval(heartbeatTimer);
        runtimeSession.manager.off("event", onEvent);
        runtimeSession.manager.off("error", onError);
        runtimeSession.manager.off("exit", onExit);
      };

      request.signal.addEventListener("abort", () => {
        cleanup();
        logRequestEnd(logger, requestLog, 499, {
          userId: user.id,
          runtimeSessionId: runtimeSession.runtimeSessionId,
          aborted: true
        });
        closeStream();
      });
    }
  });

  return new Response(stream, { headers: sseHeaders() });
}
