"use client";

export function ToolCallDisplay({ toolName, payload }: { toolName: string; payload: string }) {
  return (
    <details className="border border-warning bg-black/70 p-3 text-xs text-warning">
      <summary className="cursor-pointer uppercase tracking-wider">Claude is using {toolName}</summary>
      <pre className="mt-2 whitespace-pre-wrap wrap-break-word font-mono text-[11px] text-text">{payload}</pre>
    </details>
  );
}
