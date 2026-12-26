import { sessionLabel, shownEndReason } from "@/lib/session-status";
import type { Session } from "@/lib/types";

export function SessionStatusBadge({ status, closedReason, endReason }: Pick<Session, "status" | "closedReason" | "endReason">) {
  const neutral = Boolean(closedReason) || Boolean(shownEndReason({ status, closedReason, endReason }));
  const styleMap: Record<Session["status"], string> = {
    refining: "border border-accentAlt bg-accentAlt/20 text-accentAlt",
    approved: "border border-accent bg-accent/20 text-accent",
    executing: "border border-success bg-success/20 text-success",
    completed: "border border-success bg-success/20 text-success",
    failed: "border border-danger bg-danger/20 text-danger"
  };

  return (
    <span className={`px-3 py-1 text-[10px] font-bold uppercase tracking-wider ${neutral ? "border border-neutral-700 text-muted" : styleMap[status]}`}>
      {sessionLabel({ status, closedReason, endReason })}
    </span>
  );
}
