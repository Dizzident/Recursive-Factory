"use client";

import { FormEvent, useState } from "react";

import { MessageBubble } from "@/app/components/message-bubble";
import { PermissionDialog } from "@/app/components/permission-dialog";
import { ToolCallDisplay } from "@/app/components/tool-call-display";
import { useClaude } from "@/app/hooks/use-claude";

function canRestartFromError(error: string): boolean {
  const normalized = error.toLowerCase();
  return (
    normalized.includes("inactive") ||
    normalized.includes("disconnected") ||
    normalized.includes("expired") ||
    normalized.includes("unavailable") ||
    normalized.includes("not configured")
  );
}

export function ClaudeChat({ projectId, appSessionId }: { projectId: string; appSessionId: string }) {
  const [draft, setDraft] = useState("");
  const {
    messages,
    isStreaming,
    pendingPermission,
    sendMessage,
    approvePermission,
    denyPermission,
    authMode,
    totalCost,
    claudeSessionId,
    error,
    hostStatus,
    restartSession,
    hasEarlier,
    loadEarlier
  } = useClaude({
    projectId,
    appSessionId,
    enabled: true
  });

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = draft.trim();
    if (!next) {
      return;
    }

    await sendMessage(next);
    setDraft("");
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-3 md:grid-cols-3">
        <div className="border border-accentAlt bg-black p-3 text-xs">
          <p className="uppercase tracking-wider text-muted">Auth Mode</p>
          <p className="mt-1 font-semibold uppercase text-accentAlt">{authMode || "connecting"}</p>
        </div>
        <div className="border border-accentAlt bg-black p-3 text-xs">
          <p className="uppercase tracking-wider text-muted">Claude Session</p>
          <p className="mt-1 font-mono text-[11px] text-text">{claudeSessionId || "pending"}</p>
        </div>
        <div className="border border-accentAlt bg-black p-3 text-xs">
          <p className="uppercase tracking-wider text-muted">Total Cost (USD)</p>
          <p className="mt-1 font-semibold text-text">{totalCost !== null ? totalCost.toFixed(6) : "-"}</p>
        </div>
      </div>

      <div className="h-80 space-y-3 overflow-y-auto border border-accentAlt bg-black p-4">
        {messages.length === 0 ? <p className="text-xs text-muted">Waiting for Claude stream...</p> : null}
        {hasEarlier ? (
          <button type="button" onClick={loadEarlier} className="rf-button-secondary">
            Load earlier messages
          </button>
        ) : null}
        {messages.map((message) =>
          message.role === "tool" ? (
            <ToolCallDisplay
              key={message.id}
              toolName={message.toolName || "Tool"}
              payload={message.text}
              output={message.output}
              turnEnded={message.turnEnded}
              outputOnly={message.outputOnly}
            />
          ) : (
            <MessageBubble key={message.id} message={message} />
          )
        )}
      </div>

      {hostStatus !== "ok" ? (
        <div role="status" className="border border-accent bg-accent/10 px-3 py-2 text-sm text-accent">
          <p className="font-semibold uppercase tracking-wider">
            {hostStatus === "protocol_mismatch" ? "Agent host needs an update" : "Agent host unreachable"}
          </p>
          <p className="mt-1 text-text">
            {hostStatus === "protocol_mismatch"
              ? "The app and the agent host speak different protocol versions. The agent keeps its place; update the host or the app so both match."
              : "The app cannot reach the process that runs the agent (it may be restarting or being updated). Nothing is lost: the conversation continues there and this page reconnects by itself."}
          </p>
        </div>
      ) : null}

      {error ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          <p>{error}</p>
          {canRestartFromError(error) && (
            <button type="button" onClick={restartSession} className="rf-button-secondary border-danger text-danger hover:bg-danger">
              Restart Runtime
            </button>
          )}
        </div>
      ) : null}

      <form onSubmit={onSubmit} className="flex gap-3">
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          rows={3}
          className="rf-input flex-1"
          aria-label="Message to the agent"
          placeholder="Send follow-up instructions"
        />
        <button type="submit" className="rf-button-primary self-end" disabled={!isStreaming && !claudeSessionId}>
          Send
        </button>
      </form>

      {pendingPermission ? (
        <PermissionDialog
          pending={pendingPermission}
          onAllow={(toolUseId) => {
            void approvePermission(toolUseId);
          }}
          onDeny={(toolUseId) => {
            void denyPermission(toolUseId, "User denied this action");
          }}
        />
      ) : null}
    </div>
  );
}
