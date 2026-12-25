"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ClaudeAuthMode, ClaudePermissionRequest, ClaudeSseFrame } from "@/lib/claude/types";
import { createClientLogger } from "@/lib/logging/client-logger";

export interface ClaudeChatMessage {
  id: string;
  role: "assistant" | "user" | "tool" | "system";
  text: string;
  toolName?: string;
  /** Tool rows: the call a result answers, its output once it arrived, and whether its turn is over. */
  toolUseId?: string;
  output?: string;
  turnEnded?: boolean;
  /** A result whose call is not shown: the row is the output itself. */
  outputOnly?: boolean;
}

function toolOutputText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (content === undefined || content === null || (Array.isArray(content) && content.length === 0)) {
    return "";
  }
  return JSON.stringify(content, null, 2) ?? "";
}

/** Nothing more can arrive for the calls still open: their turn or process is over. */
function endOpenCalls(messages: ClaudeChatMessage[]): ClaudeChatMessage[] {
  return messages.map((message) => (message.role === "tool" && !message.outputOnly && message.output === undefined ? { ...message, turnEnded: true } : message));
}

/** Notices after which the process of an open call is gone. "interrupted" is not one: the turn's result follows. */
const PROCESS_ENDED_NOTICES: ReadonlySet<string> = new Set(["stopped", "paused", "host_restarted", "resumed"]);

interface UseClaudeInput {
  projectId: string;
  appSessionId: string;
  enabled: boolean;
}

interface SourceErrorDecisionInput {
  terminalEventReceived: boolean;
  readyState: number;
}

export function shouldApplyGenericDisconnectError(input: SourceErrorDecisionInput): boolean {
  if (input.terminalEventReceived) {
    return false;
  }
  return input.readyState !== EventSource.CONNECTING;
}

export interface UseClaudeReturn {
  messages: ClaudeChatMessage[];
  isStreaming: boolean;
  pendingPermission: ClaudePermissionRequest | null;
  sendMessage: (text: string) => Promise<void>;
  approvePermission: (toolUseId: string) => Promise<void>;
  denyPermission: (toolUseId: string, reason?: string) => Promise<void>;
  runtimeSessionId: string | null;
  claudeSessionId: string | null;
  totalCost: number | null;
  authMode: ClaudeAuthMode | null;
  error: string | null;
  /** The app cannot reach the agent host right now; the conversation is safe and this page reconnects by itself. */
  hostStatus: "ok" | "unreachable" | "protocol_mismatch";
  restartSession: () => void;
  /** The conversation has events before the ones shown. */
  hasEarlier: boolean;
  loadEarlier: () => void;
}

/** Events the page asks for at first; "Load earlier messages" adds as many again. */
export const HISTORY_WINDOW_EVENTS = 1000;

/** The body of a refused /api/claude/message request. */
type MessageErrorPayload = { error?: string; error_description?: string };

const logger = createClientLogger("claude.stream.client");

function createClientTabId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab-${Math.random().toString(16).slice(2)}`;
}

export function useClaude(input: UseClaudeInput): UseClaudeReturn {
  const [messages, setMessages] = useState<ClaudeChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [pendingPermission, setPendingPermission] = useState<ClaudePermissionRequest | null>(null);
  const [runtimeSessionId, setRuntimeSessionId] = useState<string | null>(null);
  const [claudeSessionId, setClaudeSessionId] = useState<string | null>(null);
  const [totalCost, setTotalCost] = useState<number | null>(null);
  const [authMode, setAuthMode] = useState<ClaudeAuthMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hostStatus, setHostStatus] = useState<"ok" | "unreachable" | "protocol_mismatch">("ok");
  const [connectionNonce, setConnectionNonce] = useState(0);
  const [windowSize, setWindowSize] = useState(HISTORY_WINDOW_EVENTS);
  const [hasEarlier, setHasEarlier] = useState(false);

  const tabIdRef = useRef<string>(createClientTabId());
  const terminalEventReceivedRef = useRef(false);
  const messageCounter = useRef(0);
  const nextMessageId = useCallback(() => {
    messageCounter.current += 1;
    return `m-${messageCounter.current}`;
  }, []);

  useEffect(() => {
    if (!input.enabled) {
      return;
    }

    setIsStreaming(true);
    setError(null);
    // A new connection replays the latest part of the conversation from the host's log.
    setMessages([]);
    setHasEarlier(false);
    terminalEventReceivedRef.current = false;

    const url = new URL("/api/claude/stream", window.location.origin);
    url.searchParams.set("projectId", input.projectId);
    url.searchParams.set("sessionId", input.appSessionId);
    url.searchParams.set("tabId", tabIdRef.current);
    url.searchParams.set("tail", String(windowSize));

    const source = new EventSource(url.toString());

    source.onmessage = (message) => {
      let frame: ClaudeSseFrame;
      try {
        frame = JSON.parse(message.data) as ClaudeSseFrame;
      } catch {
        setError("Received malformed stream event.");
        return;
      }

      setRuntimeSessionId(frame.runtimeSessionId || null);

      const { event } = frame;
      const { history } = frame;
      if (history) {
        setHasEarlier(history.startOffset > 0);
        setAuthMode(history.authMode === "subscription" ? "cli_login" : "api_key");
        if (history.claudeSessionId) {
          setClaudeSessionId(history.claudeSessionId);
        }
        if (history.totalCostUsd !== null) {
          setTotalCost(history.totalCostUsd);
        }
      }
      if (event.type === "heartbeat") {
        return;
      }
      if (event.type === "error" && (event.code === "agent_host_unreachable" || event.code === "agent_host_protocol_mismatch")) {
        // The agent host is away (restarting or being updated): nothing is lost, the browser reconnects and the
        // stream replays from where this page stopped.
        setHostStatus(event.code === "agent_host_protocol_mismatch" ? "protocol_mismatch" : "unreachable");
        setIsStreaming(false);
        return;
      }
      setHostStatus("ok");
      // Only the last frame of a stream ends it; an exit in the middle of a replay is an earlier process of the conversation.
      const isFinal = frame.final === true;

      if (event.type === "init") {
        setClaudeSessionId(event.claudeSessionId || null);
        setAuthMode(event.auth.mode);
        return;
      }

      if (event.type === "user_message") {
        if (!event.hidden && event.text.trim()) {
          setIsStreaming(true);
          setMessages((prev) => [...prev, { id: nextMessageId(), role: "user", text: event.text }]);
        }
        return;
      }

      if (event.type === "notice") {
        const notice: ClaudeChatMessage = { id: nextMessageId(), role: "system", text: event.message };
        const ends = PROCESS_ENDED_NOTICES.has(event.code);
        setMessages((prev) => [...(ends ? endOpenCalls(prev) : prev), notice]);
        return;
      }

      if (event.type === "assistant_text") {
        setIsStreaming(true);
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "assistant") {
            return [...prev.slice(0, -1), { ...last, text: `${last.text}${event.text}` }];
          }
          return [...prev, { id: nextMessageId(), role: "assistant", text: event.text }];
        });
        return;
      }

      if (event.type === "tool_use") {
        setIsStreaming(true);
        setMessages((prev) => [
          ...prev,
          {
            id: nextMessageId(),
            role: "tool",
            text: JSON.stringify(event.input, null, 2),
            toolName: event.name,
            toolUseId: event.toolUseId
          }
        ]);
        return;
      }

      if (event.type === "tool_result") {
        setPendingPermission((current) => (current && current.toolUseId === event.toolUseId ? null : current));
        const output = toolOutputText(event.content);
        const orphanId = nextMessageId();
        setMessages((prev) => {
          const call = event.toolUseId ? prev.find((message) => message.toolUseId === event.toolUseId && message.output === undefined) : undefined;
          if (!call) {
            return [...prev, { id: orphanId, role: "tool", text: output, toolName: "Output", outputOnly: true }];
          }
          return prev.map((message) => (message === call ? { ...message, output } : message));
        });
        return;
      }

      if (event.type === "permission_request") {
        setPendingPermission({
          toolUseId: event.toolUseId,
          toolName: event.toolName,
          input: event.input
        });
        return;
      }

      if (event.type === "result") {
        setMessages(endOpenCalls);
        setPendingPermission(null);
        if (typeof event.result === "string" && event.result.trim()) {
          setMessages((prev) => [...prev, { id: nextMessageId(), role: "assistant", text: event.result as string }]);
        }
        if (typeof event.totalCostUsd === "number") {
          setTotalCost(event.totalCostUsd);
        }
        if (event.claudeSessionId) {
          setClaudeSessionId(event.claudeSessionId);
        }
        setIsStreaming(false);
        return;
      }

      if (event.type === "error") {
        if (event.fatal) {
          setMessages(endOpenCalls);
        }
        setError(event.message);
        if (event.auth) {
          setAuthMode(event.auth.mode);
        }
        if (event.fatal) {
          logger.error("fatal event", {
            projectId: input.projectId,
            appSessionId: input.appSessionId,
            message: event.message,
            authMode: event.auth?.mode
          });
        } else {
          logger.warn("non-fatal event error", {
            projectId: input.projectId,
            appSessionId: input.appSessionId,
            message: event.message
          });
        }
        if (event.fatal && isFinal) {
          terminalEventReceivedRef.current = true;
          setIsStreaming(false);
          source.close();
        }
        return;
      }

      if (event.type === "exit") {
        setMessages(endOpenCalls);
        if (isFinal) {
          terminalEventReceivedRef.current = true;
          setIsStreaming(false);
          source.close();
        }
      }
    };

    source.onerror = () => {
      if (!shouldApplyGenericDisconnectError({ terminalEventReceived: terminalEventReceivedRef.current, readyState: source.readyState })) {
        return;
      }
      logger.error("disconnected", {
        projectId: input.projectId,
        appSessionId: input.appSessionId,
        readyState: source.readyState
      });
      setError("Claude stream disconnected. Restart the runtime session.");
      setIsStreaming(false);
    };

    return () => {
      source.close();
    };
  }, [connectionNonce, input.appSessionId, input.enabled, input.projectId, nextMessageId, windowSize]);

  const sendMessage = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || !runtimeSessionId) {
        return;
      }

      // The host echoes the message as an event, which adds it to the conversation (for every open tab, and on replay).
      const response = await fetch("/api/claude/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runtimeSessionId, action: "message", text: trimmed })
      });

      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as MessageErrorPayload;
        if (payload.error === "session_inactive" || payload.error === "session_detached_reconnect_required") {
          setError("Claude runtime is inactive. Restart the runtime session.");
          return;
        }
        if (payload.error === "session_expired") {
          setError("Claude runtime session expired. Restart the runtime session.");
          return;
        }
        if (payload.error === "agent_host_unreachable" || payload.error === "agent_host_protocol_mismatch" || payload.error === "agent_host_draining") {
          setError(payload.error_description || "The agent host is not available. Try again in a moment.");
          return;
        }
        setError(payload.error_description || "Failed to send message.");
      }
    },
    [runtimeSessionId]
  );

  const approvePermission = useCallback(
    async (toolUseId: string) => {
      if (!runtimeSessionId) {
        return;
      }

      const response = await fetch("/api/claude/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runtimeSessionId, action: "permission_response", toolUseId, granted: true })
      });

      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as MessageErrorPayload;
        if (payload.error === "session_inactive" || payload.error === "session_detached_reconnect_required") {
          setError("Claude runtime is inactive. Restart the runtime session.");
          return;
        }
        if (payload.error === "session_expired") {
          setError("Claude runtime session expired. Restart the runtime session.");
          return;
        }
        setError(payload.error_description || "Failed to send permission response.");
        return;
      }
      setPendingPermission(null);
    },
    [runtimeSessionId]
  );

  const denyPermission = useCallback(
    async (toolUseId: string, reason?: string) => {
      if (!runtimeSessionId) {
        return;
      }

      const response = await fetch("/api/claude/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runtimeSessionId,
          action: "permission_response",
          toolUseId,
          granted: false,
          message: reason || "User denied this action"
        })
      });

      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as MessageErrorPayload;
        if (payload.error === "session_inactive" || payload.error === "session_detached_reconnect_required") {
          setError("Claude runtime is inactive. Restart the runtime session.");
          return;
        }
        if (payload.error === "session_expired") {
          setError("Claude runtime session expired. Restart the runtime session.");
          return;
        }
        setError(payload.error_description || "Failed to send permission response.");
        return;
      }
      setPendingPermission(null);
    },
    [runtimeSessionId]
  );

  const restartSession = useCallback(() => {
    setError(null);
    setIsStreaming(true);
    setPendingPermission(null);
    setRuntimeSessionId(null);
    setConnectionNonce((value) => value + 1);
  }, []);

  // Reconnects with a larger window: a new connection replays it from the start.
  const loadEarlier = useCallback(() => {
    setWindowSize((value) => value + HISTORY_WINDOW_EVENTS);
  }, []);

  return useMemo(
    () => ({
      messages,
      isStreaming,
      pendingPermission,
      sendMessage,
      approvePermission,
      denyPermission,
      runtimeSessionId,
      claudeSessionId,
      totalCost,
      authMode,
      error,
      hostStatus,
      restartSession,
      hasEarlier,
      loadEarlier
    }),
    [messages, isStreaming, pendingPermission, sendMessage, approvePermission, denyPermission, runtimeSessionId, claudeSessionId, totalCost, authMode, error, hostStatus, restartSession, hasEarlier, loadEarlier]
  );
}
