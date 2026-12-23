/** Test seams of workflow steps: the same fakes the services they call already take. */
import type { DispatchDeps } from "@/lib/autonomy/dispatcher";
import type { FinishedWorkDeps } from "@/lib/autonomy/finished-work";
import type { OwnerRunDeps } from "@/lib/playbooks/owner-run";
import type { PlaybookRunnerDeps } from "@/lib/playbooks/runner";
import type { OwnerChoice, OwnerQuestion } from "@/lib/workflows/owner";

export interface WorkflowDeps {
  now?: () => Date;
  playbook?: PlaybookRunnerDeps;
  owner?: OwnerRunDeps;
  dispatch?: DispatchDeps;
  finishedWork?: FinishedWorkDeps;
  /** The Quality Manager's user journeys on rf/integration, for its release review (instead of asking git). */
  journeys?: (projectId: string) => string | undefined;
  ownerDecide?: (question: OwnerQuestion, deps: WorkflowDeps) => Promise<OwnerChoice>;
}
