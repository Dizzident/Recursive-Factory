import { RUN_STATUS_LABELS, RUN_STATUS_STYLES } from "@/lib/playbooks/view";
import type { PlaybookRunStatus } from "@/lib/types";

export function PlaybookRunStatusBadge({ status }: { status: PlaybookRunStatus }) {
  return (
    <span className={`px-3 py-1 text-[10px] font-bold uppercase tracking-wider ${RUN_STATUS_STYLES[status]}`}>
      {RUN_STATUS_LABELS[status]}
    </span>
  );
}
