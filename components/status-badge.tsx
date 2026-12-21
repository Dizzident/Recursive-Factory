import type { Session } from "@/lib/types";

export function sessionStatusLabel(status: Session["status"]): string {
  if (status === "approved") return "Awaiting approval";
  return status.replace("_", " ");
}

export function SessionStatusBadge({ status }: { status: Session["status"] }) {
  const styleMap: Record<Session["status"], string> = {
    pending_input: "border border-warning bg-warning/20 text-warning",
    refining: "border border-accentAlt bg-accentAlt/20 text-accentAlt",
    approved: "border border-accent bg-accent/20 text-accent",
    executing: "border border-success bg-success/20 text-success",
    completed: "border border-success bg-success/20 text-success",
    failed: "border border-danger bg-danger/20 text-danger"
  };

  return (
    <span className={`px-3 py-1 text-[10px] font-bold uppercase tracking-wider ${styleMap[status]}`}>
      {sessionStatusLabel(status)}
    </span>
  );
}
