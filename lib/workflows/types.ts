/** Playbook workflows: a named DAG of steps, and persisted runs of it with one shared thread. See docs/WORKFLOWS.md. */

export type StepKind = "playbook" | "owner" | "session" | "gate" | "decision" | "action";
export type StepOutcome = "pass" | "request_changes" | "escalate" | "failed";
export const STEP_OUTCOMES: readonly StepOutcome[] = ["pass", "request_changes", "escalate", "failed"];
export const STEP_KINDS: readonly StepKind[] = ["playbook", "owner", "session", "gate", "decision", "action"];

export interface StepDefinition {
  id: string;
  name: string;
  /** Who does it: the lane in the graph. */
  role: string;
  kind: StepKind;
  /** Handler id (lib/workflows/steps). */
  uses: string;
  needs: string[];
  params?: Record<string, string>;
  /** Waits for all inputs and runs whatever their outcomes were. Other steps only run after inputs that passed. */
  join?: boolean;
  /** A review or a check: removing or bypassing it in delivery or release is a policy loosening. */
  guard?: boolean;
  /** A place kept for a role that does not exist yet: always skipped, shown as such. */
  slot?: string;
  /** Where an outcome goes back to, and how many times before the workflow owner decides. */
  loop?: Partial<Record<Exclude<StepOutcome, "pass">, { to: string; limit: number }>>;
}

export type TriggerDefinition =
  | { kind: "cron"; cron: string }
  | { kind: "event"; event: "session_ended" | "integrated" | "integration_ready" | "tasks_queued" | "decision_answered" | "feedback" }
  | { kind: "finding"; severity: "info" | "warning" | "critical"; findingKind: "attention" | "improvement" | "info" }
  | { kind: "workflow"; templateKey: string; status: "completed" | "failed" }
  | { kind: "manual" };

export interface WorkflowDefinition {
  id: string;
  projectId: string;
  templateKey: string;
  name: string;
  description: string;
  enabled: boolean;
  /** Owner role: template keys of owner playbooks, first one the project has wins. */
  ownerRoles: string[];
  steps: StepDefinition[];
  triggers: TriggerDefinition[];
  /** Claude budget of one whole run, USD. */
  budgetUsd: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowVersion {
  id: string;
  workflowId: string;
  projectId: string;
  number: number;
  definition: WorkflowDefinition;
  author: string;
  note: string;
  createdAt: string;
}

export interface StepRef {
  playbookRunId?: string;
  sessionId?: string;
  decisionId?: string;
}

export type StepStatus = "waiting" | "running" | "done" | "skipped";

export interface StepState {
  status: StepStatus;
  outcome?: StepOutcome;
  /** How many times the step was started. */
  attempts: number;
  /** Hand-backs this step has sent so far. */
  rounds: number;
  ref?: StepRef;
  detail?: string;
  reasons?: string[];
  /** The step waits for a person. */
  awaitingPerson?: boolean;
  /** Why a skipped step was skipped: "blocked" means an input did not pass. */
  skip?: "blocked" | "not_needed" | "unavailable" | "cancelled";
  data?: Record<string, unknown>;
  startedAt?: string;
  finishedAt?: string;
}

export type RunStatus = "running" | "waiting" | "completed" | "failed" | "cancelled";
export const ACTIVE_RUN: readonly RunStatus[] = ["running", "waiting"];

export interface WorkflowRun {
  id: string;
  projectId: string;
  workflowId: string;
  templateKey: string;
  version: number;
  title: string;
  /** The definition as it was when the run started: later edits do not change a run in progress. */
  steps: StepDefinition[];
  states: Record<string, StepState>;
  status: RunStatus;
  /** One run per trigger occurrence. */
  trigger: { kind: TriggerDefinition["kind"] | "dispatch" | "upgrade"; key: string };
  subject: { sessionId?: string; taskIds?: string[]; text?: string; userId?: string };
  ownerRole: string;
  budgetUsd: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface ThreadMessage {
  id: string;
  runId: string;
  projectId: string;
  /** Order within the run. */
  seq: number;
  stepId?: string;
  /** Who: the role, and the playbook run or session that spoke. */
  role: string;
  kind: "step" | "note" | "handback" | "report";
  verdict?: StepOutcome | "skipped";
  summary: string;
  reasons?: string[];
  evidence?: Array<{ label: string; href: string }>;
  createdAt: string;
}
