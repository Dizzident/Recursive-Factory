import { getSessionUser } from "@/lib/auth";
import { resolveClaudeRuntimeAuth } from "@/lib/claude/auth-resolver";
import { HostOutdated, HostUnreachable, ProtocolMismatch, getHostClient } from "@/lib/agent-host/client";
import type { HostSubscription } from "@/lib/agent-host/client";
import { HostSessionLink, credentialEnvOnly } from "@/lib/agent-host/session-link";
import { resolveStartOffset, resolveTail } from "@/lib/agent-host/stream-offset";
import { noteHostReachable, noteHostUnreachable } from "@/lib/agent-host/backoff";
import { resolveDisallowedTools } from "@/lib/claude/claude-session";
import { initialExecutionPrompt } from "@/lib/claude/session-plan";
import { browserAttached } from "@/lib/claude/permission-requests";
import { queueOwnerBootstrapTasks } from "@/lib/playbooks/owner-guidance";
import { detectPlanDrift } from "@/lib/plan-drift";
import { makeProjectDirectory } from "@/lib/project-files";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { attachRuntimeRecorder } from "@/lib/claude/runtime-recorder";
import {
  ensureRuntimeSession,
  findLiveRuntimeTabForAppSession,
  markRuntimeSessionStarted,
  touchRuntimeSessionActivity
} from "@/lib/claude/runtime-session-service";
import type { ClaudeEvent, ClaudeSseFrame } from "@/lib/claude/types";
import {
  getSessionById,
  getSystemSettings,
  hasProjectAccess,
  updateSessionClaudeRuntime
} from "@/lib/mock-db";
import { isSlotReserved, releaseSlot, reserveSlot } from "@/lib/parallel/capacity";
import { prepareSessionWorkspace } from "@/lib/session-workspace";
import { transitionSession } from "@/lib/session-lifecycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const logger = getLogger("api.claude.stream");

/** `id` is the event's offset in the conversation log: a reconnecting browser sends it back as Last-Event-ID. */
function buildSseFrame(payload: ClaudeSseFrame, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(payload)}\n\n`;
}

function sseHeaders(): HeadersInit {
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive"
  };
}

function buildSingleEventStream(payload: ClaudeSseFrame, retry = false): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // `retry` asks the browser to reconnect in 5 s (the agent host may be back by then).
      controller.enqueue(encoder.encode(`${retry ? "retry: 5000\n" : ""}${buildSseFrame(payload)}`));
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

  const refuseClosed = () => {
    logRequestEnd(logger, requestLog, 409, { userId: user.id, reason: "closed_plan" });
    return new Response(JSON.stringify({ error: "session_closed", error_description: "The app closed this plan before it started; it has no conversation to open." }), {
      status: 409,
      headers: { "Content-Type": "application/json" }
    });
  };
  if (appSession.closedReason) {
    return refuseClosed();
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
  makeProjectDirectory(projectIdentity, workingDirectory);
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

  // Read again: the plan may have been closed while the workspace and login were prepared. From here the slot is held
  // until the start is recorded, so a waiting plan cannot be released underneath it.
  const current = getSessionById(appSessionId);
  if (current?.closedReason) {
    return refuseClosed();
  }
  const reserving = current?.status === "approved" && !isSlotReserved(appSessionId);
  if (reserving) reserveSlot(appSessionId);
  // Every way out of the start, a thrown error included, gives the held slot back: a slot left held would count the
  // plan as running until the app restarts.
  const startConversation = async () => {
    const runtimeSession = ensureRuntimeSession({
      userId: user.id,
      projectId,
      appSessionId,
      tabId,
      storagePath: settings.runtimeDataRoot,
      cwd: workingDirectory,
      auth: auth.info,
      createManager: ({ runtimeSessionId, snapshotDir }) => new HostSessionLink({ runtimeSessionId, appSessionId, projectId, snapshotDir })
    });
    const runtimeSessionId = runtimeSession.runtimeSessionId;

    updateSessionClaudeRuntime({
      sessionId: appSessionId,
      runtimeSessionId,
      authMode: runtimeSession.auth.mode
    });

    attachRuntimeRecorder({ manager: runtimeSession.manager, runtimeSessionId, appSessionId, projectId });

    // The conversation lives in the agent host: attach to its process (a restart of this server did not touch it), or
    // start one. A paused conversation (host update) stays paused and is resumed by the host's update flow.
    // One list for the prompt that names the denied commands and for the CLI that denies them.
    const disallowedTools = resolveDisallowedTools();
    const startingSession = getSessionById(appSessionId) ?? appSession;
    const drift = detectPlanDrift(startingSession, runtimeSession.claudeSessionId);
    const initialPrompt = initialExecutionPrompt(startingSession, runtimeSession.claudeSessionId, disallowedTools, drift);
    let mode: "attached" | "started" | "paused";
    try {
      mode = await runtimeSession.manager.attachOrStart({
        appSessionId,
        projectId,
        cwd: workingDirectory,
        snapshotDir: runtimeSession.snapshotDir,
        env: credentialEnvOnly(auth.env),
        options: {
          maxTurns: EXECUTION_MAX_TURNS,
          permissionMode: settings.sessionPermissionMode,
          disallowedTools,
          resumeSessionId: runtimeSession.claudeSessionId || appSession.claudeSessionId
        },
        message: initialPrompt || undefined,
        messageKind: initialPrompt ? "execution" : "continuation"
      });
      noteHostReachable();
    } catch (error) {
      const outdated = error instanceof HostOutdated;
      if (error instanceof HostUnreachable || error instanceof ProtocolMismatch) {
        noteHostUnreachable();
      }
      // The browser waits and reconnects in both cases.
      const unreachable = outdated || error instanceof HostUnreachable || error instanceof ProtocolMismatch;
      const message = error instanceof Error ? error.message : "The agent host could not start the conversation.";
      scopedRequestLogger.error("agent host request failed", { runtimeSessionId, error: serializeError(error), unreachable });
      logRequestEnd(logger, requestLog, 200, { userId: user.id, streamEvent: unreachable ? "agent_host_unreachable" : "agent_host_error" });
      // Not fatal for the conversation (nothing is lost): the browser keeps its place and reconnects on its own.
      return { failed: buildSingleEventStream({
        runtimeSessionId,
        appSessionId,
        projectId,
        event: {
          type: "error",
          message,
          fatal: !unreachable,
          code: error instanceof ProtocolMismatch ? "agent_host_protocol_mismatch" : unreachable ? "agent_host_unreachable" : undefined,
          auth: runtimeSession.auth
        },
        final: !unreachable
      }, unreachable) };
    }

    if (mode === "started") {
      markRuntimeSessionStarted(runtimeSessionId);
      if (appSession.status !== "completed" && appSession.status !== "failed") {
        transitionSession(appSessionId, "executing");
      }
      if (initialPrompt) queueOwnerBootstrapTasks(projectId, startingSession.worktreePath);
    }
    return { runtimeSession, runtimeSessionId };
  };
  let conversation: Awaited<ReturnType<typeof startConversation>>;
  try {
    conversation = await startConversation();
  } finally {
    if (reserving) releaseSlot(appSessionId);
  }
  if (conversation.failed) return conversation.failed;
  const { runtimeSession, runtimeSessionId } = conversation;

  // Latest events only: the host says how long the log is, and what the header needs from the part left out.
  let history: ClaudeSseFrame["history"];
  let startOffset = resolveStartOffset(request);
  if (resolveTail(request) !== undefined) {
    try {
      const info = (await getHostClient().status(runtimeSessionId)).sessions[0];
      if (!info) {
        throw new Error("The agent host has no status for this conversation.");
      }
      startOffset = resolveStartOffset(request, info.nextOffset);
      history = {
        startOffset,
        claudeSessionId: info.claudeSessionId || runtimeSession.claudeSessionId || null,
        totalCostUsd: info.costUsd > 0 ? info.costUsd : null,
        authMode: runtimeSession.auth.mode === "cli_login" ? "subscription" : "api key"
      };
    } catch (error) {
      const mismatch = error instanceof ProtocolMismatch;
      if (mismatch || error instanceof HostUnreachable) {
        noteHostUnreachable();
      }
      scopedRequestLogger.error("agent host status failed", { runtimeSessionId, error: serializeError(error) });
      logRequestEnd(logger, requestLog, 200, { userId: user.id, streamEvent: "agent_host_unreachable" });
      return buildSingleEventStream({
        runtimeSessionId,
        appSessionId,
        projectId,
        event: {
          type: "error",
          message: error instanceof Error ? error.message : "The agent host did not answer.",
          fatal: false,
          code: mismatch ? "agent_host_protocol_mismatch" : "agent_host_unreachable",
          auth: runtimeSession.auth
        }
      }, true);
    }
  }

  const encoder = new TextEncoder();
  let subscription: HostSubscription | undefined;
  let cleanupStream: (() => void) | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const closeStream = () => {
        if (closed) {
          return;
        }
        closed = true;
        cleanupStream?.();
        controller.close();
      };

      const emit = (event: ClaudeEvent, offset?: number, final?: boolean) => {
        if (closed) {
          return;
        }
        const frame: ClaudeSseFrame = {
          runtimeSessionId,
          appSessionId,
          projectId,
          event,
          recovered: runtimeSession.recovered || undefined,
          offset,
          final: final || undefined
        };
        controller.enqueue(encoder.encode(buildSseFrame(frame, offset)));
      };

      if (history) {
        const frame: ClaudeSseFrame = {
          runtimeSessionId,
          appSessionId,
          projectId,
          event: { type: "heartbeat", at: new Date().toISOString() },
          history
        };
        controller.enqueue(encoder.encode(buildSseFrame(frame)));
      }

      const heartbeatTimer = setInterval(() => {
        touchRuntimeSessionActivity(runtimeSessionId);
        emit({ type: "heartbeat", at: new Date().toISOString() });
      }, 15000);

      const detach = browserAttached(runtimeSessionId);
      cleanupStream = () => {
        detach();
        clearInterval(heartbeatTimer);
        subscription?.close();
      };

      // Replays the logged events from the browser's offset, then follows live ones: a reload, a dropped connection
      // or a restart of this server shows the whole conversation again.
      subscription = getHostClient().subscribe(runtimeSessionId, startOffset, {
        onEvent: (offset, _at, event) => emit(event, offset),
        onState: (info) => {
          if (info.state === "exited") {
            emit({ type: "exit", code: info.exitCode ?? null, signal: null }, undefined, true);
            logRequestEnd(logger, requestLog, 200, { userId: user.id, runtimeSessionId, exitCode: info.exitCode ?? null });
            closeStream();
          }
        },
        onClose: (error) => {
          if (closed || !error) {
            return;
          }
          const unreachable = error instanceof HostUnreachable || error instanceof ProtocolMismatch;
          scopedRequestLogger.warn("agent host subscription lost", { runtimeSessionId, error: serializeError(error) });
          emit({
            type: "error",
            message: error.message,
            code: error instanceof ProtocolMismatch ? "agent_host_protocol_mismatch" : unreachable ? "agent_host_unreachable" : undefined,
            auth: runtimeSession.auth
          });
          closeStream();
        }
      });

      const onAbort = () => {
        logRequestEnd(logger, requestLog, 499, { userId: user.id, runtimeSessionId, aborted: true });
        closeStream();
      };
      request.signal.addEventListener("abort", onAbort);
      // Gone before the stream was built: no event follows, and the browser would count as attached for good.
      if (request.signal.aborted) onAbort();
    },
    cancel() {
      cleanupStream?.();
    }
  });

  return new Response(stream, { headers: sseHeaders() });
}
