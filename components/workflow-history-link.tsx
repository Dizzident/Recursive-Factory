import Link from "next/link";

import { deliveryRunsFor } from "@/lib/workflows/delivery";
import { getRun } from "@/lib/workflows/store";
import type { DecisionAction } from "@/lib/types";

/** Link to the workflow run (the change's whole history) of a session or decision, when there is one. */
export function WorkflowHistoryLink({ sessionId, action, className = "text-xs uppercase tracking-wider" }: { sessionId?: string; action?: DecisionAction; className?: string }) {
  const session = sessionId ?? (action && "sessionId" in action ? action.sessionId : undefined);
  const run = action?.type === "workflow_step" ? getRun(action.runId) : session ? deliveryRunsFor(session)[0] : undefined;
  if (!run) return null;
  return (
    <Link href={`/projects/${run.projectId}/workflows/${run.id}`} className={className}>
      Workflow history
    </Link>
  );
}
