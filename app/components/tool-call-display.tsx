"use client";

interface ToolCallDisplayProps {
  toolName: string;
  /** The call's input, or the output itself when `outputOnly`. */
  payload: string;
  output?: string;
  turnEnded?: boolean;
  outputOnly?: boolean;
}

const PRE = "mt-2 whitespace-pre-wrap wrap-break-word font-mono text-[11px] text-text";

export function ToolCallDisplay({ toolName, payload, output, turnEnded, outputOnly }: ToolCallDisplayProps) {
  // More can arrive only until the call's turn is over.
  const missing = outputOnly || output !== undefined ? null : turnEnded ? "No output recorded" : "Waiting for output";
  return (
    <details className="border border-neutral-700 bg-black/70 p-3 text-xs text-muted">
      <summary className="cursor-pointer truncate uppercase tracking-wider">
        {toolName}
        {missing ? ` · ${missing.toLowerCase()}` : ""}
      </summary>
      {outputOnly ? (
        <pre className={PRE}>{payload || "Empty output."}</pre>
      ) : (
        <>
          <pre className={PRE}>{payload}</pre>
          {missing ? (
            <p className="mt-2">{missing}.</p>
          ) : (
            <>
              <p className="mt-2 uppercase tracking-wider">Output</p>
              <pre className={PRE}>{output || "Empty output."}</pre>
            </>
          )}
        </>
      )}
    </details>
  );
}
