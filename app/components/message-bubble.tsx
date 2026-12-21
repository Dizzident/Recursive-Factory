"use client";

import type { ClaudeChatMessage } from "@/app/hooks/use-claude";

export function MessageBubble({ message }: { message: ClaudeChatMessage }) {
  const toneClass =
    message.role === "assistant"
      ? "border-accentAlt text-accentAlt"
      : message.role === "user"
        ? "border-accent text-accent"
        : message.role === "tool"
          ? "border-warning text-warning"
          : "border-neutral-700 text-muted";

  return (
    <div className={`border bg-black/70 p-3 text-sm ${toneClass}`}>
      <p className="mb-1 text-xs uppercase tracking-wider opacity-70">{message.toolName || message.role}</p>
      <pre className="whitespace-pre-wrap wrap-break-word font-mono text-xs leading-relaxed">{message.text}</pre>
    </div>
  );
}
