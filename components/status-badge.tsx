import { sessionLabel } from "@/lib/session-status";
import type { Session } from "@/lib/types";

export function SessionStatusBadge({ status, closedReason }: { status: Session["status"]; closedReason?: Session["closedReason"] }) {
  const styleMap: Record<Session["status"], string> = {
    pending_input: "border border-warning bg-warning/20 text-warning",
    refining: "border border-accentAlt bg-accentAlt/20 text-accentAlt",
    approved: "border border-accent bg-accent/20 text-accent",
    executing: "border border-success bg-success/20 text-success",
    completed: "border border-success bg-success/20 text-success",
    failed: "border border-danger bg-danger/20 text-danger"
  };

  return (
    <span className={`px-3 py-1 text-[10px] font-bold uppercase tracking-wider ${closedReason ? "border border-neutral-700 text-muted" : styleMap[status]}`}>
      {sessionLabel({ status, closedReason })}
    </span>
  );
}
