import type { Session } from "@/lib/types";

export function SessionStatusBadge({ status }: { status: Session["status"] }) {
  const styleMap: Record<Session["status"], string> = {
    pending_input: "bg-amber-100 text-amber-700",
    refining: "bg-sky-100 text-sky-700",
    approved: "bg-indigo-100 text-indigo-700",
    executing: "bg-emerald-100 text-emerald-700",
    completed: "bg-teal-100 text-teal-700",
    failed: "bg-red-100 text-red-700"
  };

  return (
    <span className={`rounded-full px-3 py-1 text-xs font-semibold uppercase ${styleMap[status]}`}>
      {status.replace("_", " ")}
    </span>
  );
}
