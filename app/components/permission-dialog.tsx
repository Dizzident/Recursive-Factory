"use client";

import { Dialog } from "@/components/dialog";
import type { ClaudePermissionRequest } from "@/lib/claude/types";

export function PermissionDialog({
  pending,
  onAllow,
  onDeny
}: {
  pending: ClaudePermissionRequest;
  onAllow: (toolUseId: string) => void;
  onDeny: (toolUseId: string) => void;
}) {
  return (
    // Escape is Deny. The dialog itself has the first focus, so a stray Enter or Space answers nothing.
    <Dialog
      labelledBy="permission-dialog-title"
      focusKey={pending.toolUseId}
      onEscape={() => onDeny(pending.toolUseId)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
    >
      <div className="w-full max-w-xl border border-warning bg-panel p-5">
        <h2 id="permission-dialog-title" className="text-lg font-semibold uppercase tracking-wider text-warning">Permission Required</h2>
        <p className="mt-2 text-sm text-muted">Claude requested access to run a tool that requires approval.</p>

        <div className="mt-4 space-y-2 text-sm">
          <p>
            <span className="text-muted">Tool:</span> <span className="font-semibold text-warning">{pending.toolName}</span>
          </p>
          <pre tabIndex={0} className="max-h-56 overflow-auto border border-neutral-800 bg-black p-3 text-xs text-text">
            {JSON.stringify(pending.input, null, 2)}
          </pre>
        </div>

        <div className="mt-5 flex gap-3">
          <button
            type="button"
            onClick={() => onAllow(pending.toolUseId)}
            className="rf-button-primary border-success bg-success text-black"
          >
            Allow
          </button>
          <button
            type="button"
            onClick={() => onDeny(pending.toolUseId)}
            className="rf-button-secondary border-danger text-danger hover:bg-danger"
          >
            Deny
          </button>
        </div>
      </div>
    </Dialog>
  );
}
