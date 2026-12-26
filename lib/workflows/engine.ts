/**
 * Runs workflow runs. State lives in the run record; a step handler is asked again for every running step, so a run
 * resumes after a restart from what the step recorded (a playbook run, session or decision) instead of repeating it.
 * One advance of a run at a time; ready steps of a run execute in parallel.
 */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecisionAgain } from "@/lib/autonomy/decisions";
import { answeredSentence } from "@/lib/autonomy/labels";
import { isUpdateQuiesced } from "@/lib/host-updater/quiesce";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getAttentionItem, sumClaudeUsage, withdrawDecisionItem } from "@/lib/mock-db";
import { redactText, truncateAtSentence } from "@/lib/playbooks/text";
import { decideWithOwner } from "@/lib/workflows/owner";
import type { OwnerChoice } from "@/lib/workflows/owner";
import { emitWorkflowSignal } from "@/lib/workflows/signals";
import { getRun, listRuns, newRunId, saveRun, updateRun } from "@/lib/workflows/store";
import { handlerFor } from "@/lib/workflows/steps";
import { postMessage, threadContext, listThread } from "@/lib/workflows/thread";
import { ancestorsOf } from "@/lib/workflows/validate";
import { ACTIVE_RUN } from "@/lib/workflows/types";
import type { StepDefinition, StepOutcome, StepRef, StepState, ThreadMessage, WorkflowDefinition, WorkflowRun } from "@/lib/workflows/types";
import type { WorkflowDeps } from "@/lib/workflows/deps";

const logger = getLogger("workflows.engine");

export type StepResult =
  | { status: "waiting"; ref?: StepRef; detail?: string; awaitingPerson?: boolean; data?: Record<string, unknown> }
  | {
      status: "done";
      outcome: StepOutcome;
      summary?: string;
      reasons?: string[];
      evidence?: ThreadMessage["evidence"];
      ref?: StepRef;
      data?: Record<string, unknown>;
      /** Posts nothing to the thread. */
      silent?: boolean;
    }
  | {
      status: "skipped";
      detail: string;
      skip?: StepState["skip"];
      data?: Record<string, unknown>;
      silent?: boolean;
      /** Ends the whole run as cancelled: this and every unfinished step is skipped with `detail`. Open decisions stay. */
      endRun?: boolean;
    };

export interface StepContext {
  run: WorkflowRun;
  step: StepDefinition;
  state: StepState;
  deps: WorkflowDeps;
  /** Values shared by the steps of one advance call (never persisted). */
  bag: Record<string, unknown>;
  /** The thread as it was when this step started, less what the `without` steps said. */
  thread: (without?: readonly string[]) => string;
  /** Persists progress (a reference to what was started) before the step's result is known. */
  remember: (patch: { ref?: StepRef; data?: Record<string, unknown> }) => void;
  now: Date;
}

export type StepHandler = (context: StepContext) => Promise<StepResult> | StepResult;

export interface AdvanceOptions {
  deps?: WorkflowDeps;
  bag?: Record<string, unknown>;
}

const emptyState = (): StepState => ({ status: "waiting", attempts: 0, rounds: 0 });

export interface StartRunInput {
  definition: WorkflowDefinition;
  trigger: WorkflowRun["trigger"];
  title: string;
  subject?: WorkflowRun["subject"];
  /** Steps that already happened (a manual session starts at the developer step). */
  preset?: Record<string, Partial<StepState>>;
}

/** Creates the run of one trigger occurrence; the same occurrence returns the run it already has. */
export function startRun(input: StartRunInput): { run: WorkflowRun; created: boolean } {
  const { definition } = input;
  const existing = listRuns(definition.projectId).find((run) => run.workflowId === definition.id && run.trigger.key === input.trigger.key);
  if (existing) return { run: existing, created: false };
  const timestamp = new Date().toISOString();
  const run = saveRun({
    id: newRunId(),
    projectId: definition.projectId,
    workflowId: definition.id,
    templateKey: definition.templateKey,
    version: definition.version,
    title: redactText(input.title).slice(0, 160),
    steps: definition.steps,
    states: Object.fromEntries(definition.steps.map((step) => [step.id, { ...emptyState(), ...input.preset?.[step.id] }])),
    status: "running",
    trigger: input.trigger,
    subject: input.subject ?? {},
    ownerRole: definition.ownerRoles[0],
    budgetUsd: definition.budgetUsd,
    createdAt: timestamp,
    updatedAt: timestamp
  });
  logger.info("workflow run started", { projectId: run.projectId, runId: run.id, workflow: run.templateKey, trigger: run.trigger.kind });
  return { run, created: true };
}

/** A need is satisfied when it passed, or was skipped for a reason other than being blocked. */
function passed(state: StepState): boolean {
  return state.status === "done" ? state.outcome === "pass" : state.status === "skipped" && state.skip !== "blocked" && state.skip !== "cancelled";
}

const finished = (state: StepState) => state.status === "done" || state.status === "skipped";

/** Every step that depends on `id`, including itself. */
function downstreamOf(steps: readonly StepDefinition[], id: string): string[] {
  return steps.filter((step) => step.id === id || ancestorsOf(steps, step.id).has(id)).map((step) => step.id);
}

/** Puts a step and everything after it back to waiting. Hand-back and attempt counts survive. */
export function resetFrom(runId: string, stepId: string): WorkflowRun | undefined {
  return updateRun(runId, (run) => {
    for (const id of downstreamOf(run.steps, stepId)) {
      const state = run.states[id];
      run.states[id] = { ...emptyState(), attempts: state.attempts, rounds: state.rounds };
    }
    run.status = "running";
    run.finishedAt = undefined;
  });
}

export function runCostUsd(run: WorkflowRun): number {
  const refs = new Set<string>();
  for (const state of Object.values(run.states)) {
    if (state.ref?.playbookRunId) refs.add(state.ref.playbookRunId);
    if (state.ref?.sessionId) refs.add(state.ref.sessionId);
    for (const id of (state.data?.runIds as string[] | undefined) ?? []) refs.add(id);
  }
  if (run.subject.sessionId) refs.add(run.subject.sessionId);
  return sumClaudeUsage(run.projectId, run.createdAt, [...refs]);
}

const globalEngine = globalThis as typeof globalThis & { __rfWorkflowAdvancing?: Set<string>; __rfWorkflowRerun?: Set<string> };
const advancing = (globalEngine.__rfWorkflowAdvancing ??= new Set<string>());
const rerun = (globalEngine.__rfWorkflowRerun ??= new Set<string>());

export function isAdvancing(runId: string): boolean {
  return advancing.has(runId);
}

/**
 * Moves a run as far as it can go now. A call while the run is already advancing returns at once and the running
 * advance looks again when it is done (steps may cause signals about their own run).
 */
export async function advanceRun(runId: string, options: AdvanceOptions = {}): Promise<WorkflowRun | undefined> {
  // No step starts while the host updater waits to replace the app; the autopilot's tick advances the run afterwards.
  if (isUpdateQuiesced()) {
    return getRun(runId);
  }
  if (advancing.has(runId)) {
    rerun.add(runId);
    return getRun(runId);
  }
  advancing.add(runId);
  const bag = options.bag ?? {};
  try {
    do {
      rerun.delete(runId);
      const polled = new Set<string>();
      for (;;) {
        const run = getRun(runId);
        if (!run || !ACTIVE_RUN.includes(run.status)) break;
        const blocked = run.steps.filter((step) => !step.join && run.states[step.id].status === "waiting" && step.needs.every((need) => finished(run.states[need])) && !step.needs.every((need) => passed(run.states[need])));
        if (blocked.length) {
          updateRun(runId, (fresh) => {
            for (const step of blocked) {
              fresh.states[step.id] = { ...fresh.states[step.id], status: "skipped", skip: "blocked", detail: "An earlier step did not pass.", finishedAt: new Date().toISOString() };
            }
          });
          continue;
        }
        const batch = run.steps.filter((step) => {
          const state = run.states[step.id];
          if (polled.has(step.id)) return false;
          return state.status === "running" || (state.status === "waiting" && step.needs.every((need) => finished(run.states[need])));
        });
        if (!batch.length) break;
        batch.forEach((step) => polled.add(step.id));
        const results = await Promise.all(batch.map((step) => executeStep(runId, step, options.deps ?? {}, bag)));
        // A hand-back reset steps: they may run again in this same advance.
        for (const reset of results.flat()) polled.delete(reset);
      }
      settle(runId);
    } while (rerun.has(runId));
  } finally {
    advancing.delete(runId);
    rerun.delete(runId);
  }
  return getRun(runId);
}

/** Runs one step once and records the result. Returns the steps it put back to waiting. */
async function executeStep(runId: string, step: StepDefinition, deps: WorkflowDeps, bag: Record<string, unknown>): Promise<string[]> {
  const now = deps.now?.() ?? new Date();
  const before = getRun(runId)!;
  const first = before.states[step.id].status === "waiting";
  if (first && step.join && step.needs.length > 1) {
    const inputs = step.needs.map((need) => {
      const state = before.states[need];
      return `${before.steps.find((entry) => entry.id === need)!.name}: ${state.status === "skipped" ? "skipped" : state.outcome}`;
    });
    postMessage(before, { stepId: step.id, role: `${before.ownerRole} (owner)`, kind: "note", summary: `All inputs are in. ${inputs.join("; ")}.` });
  }
  const run = updateRun(runId, (fresh) => {
    const state = fresh.states[step.id];
    fresh.states[step.id] = { ...state, status: "running", attempts: state.attempts + (first ? 1 : 0), startedAt: state.startedAt ?? now.toISOString() };
  })!;
  const state = run.states[step.id];
  const startSeq = (state.data?.startSeq as number | undefined) ?? (listThread(runId).at(-1)?.seq ?? 0) + 1;
  const context = { projectId: run.projectId, runId, sessionId: run.subject.sessionId, stepId: step.id, workflow: run.templateKey };
  const remember: StepContext["remember"] = (patch) => {
    updateRun(runId, (fresh) => {
      const current = fresh.states[step.id];
      fresh.states[step.id] = { ...current, ref: { ...current.ref, ...patch.ref }, data: { ...current.data, ...patch.data, startSeq } };
    });
  };
  if (first) {
    remember({});
    logger.info("workflow step start", context);
  }

  let result: StepResult;
  try {
    const escalation = state.data?.escalation as Escalation | undefined;
    if (escalation) {
      return await continueEscalation(runId, step, escalation);
    }
    const paid = (step.kind === "playbook" || step.kind === "owner") && step.uses !== "slot" && !state.ref?.playbookRunId;
    if (first && paid && runCostUsd(run) >= run.budgetUsd) {
      result = { status: "done", outcome: "failed", summary: `The run's budget of $${run.budgetUsd} is used up, so ${step.name} did not run.` };
    } else {
      result = await handlerFor(step.uses)({ run, step, state, deps, bag, thread: (without) => threadContext(runId, startSeq, undefined, without), remember, now });
    }
  } catch (error) {
    logger.error("workflow step failed", { ...context, error: serializeError(error) });
    result = { status: "done", outcome: "failed", summary: `${step.name} could not run.` };
  }
  // Cancelled while the step was working: its result changes nothing.
  if (!ACTIVE_RUN.includes(getRun(runId)!.status)) return [];
  return applyResult(runId, step, result, deps);
}

async function applyResult(runId: string, step: StepDefinition, result: StepResult, deps: WorkflowDeps): Promise<string[]> {
  const run = getRun(runId)!;
  const state = run.states[step.id];
  const timestamp = new Date().toISOString();
  // What a step says is shown in pages and the live stream and kept in the run: redacted before any of it is stored.
  if (result.status !== "done") result = { ...result, detail: result.detail === undefined ? undefined : redactText(result.detail) } as StepResult;
  else result = { ...result, summary: result.summary === undefined ? undefined : redactText(result.summary), reasons: result.reasons?.map(redactText) };
  const data = result.data ? { ...state.data, ...result.data } : state.data;
  if (result.status === "waiting") {
    updateRun(runId, (fresh) => {
      const current = fresh.states[step.id];
      fresh.states[step.id] = { ...current, ref: { ...current.ref, ...result.ref }, detail: result.detail, awaitingPerson: result.awaitingPerson, data: result.data ? { ...current.data, ...result.data } : current.data };
    });
    return [];
  }
  if (result.status === "skipped" && result.endRun) {
    const detail = result.detail;
    updateRun(runId, (fresh) => {
      for (const { id } of fresh.steps) {
        const current = fresh.states[id];
        if (!finished(current)) fresh.states[id] = { ...current, status: "skipped", skip: "cancelled", detail, awaitingPerson: false, finishedAt: timestamp };
      }
    });
    finish(runId, "cancelled");
    return [];
  }
  if (result.status === "skipped") {
    updateRun(runId, (fresh) => {
      fresh.states[step.id] = { ...fresh.states[step.id], status: "skipped", skip: result.skip ?? "not_needed", detail: result.detail, data, awaitingPerson: false, finishedAt: timestamp };
    });
    if (!result.silent) postMessage(run, { stepId: step.id, role: step.role, kind: "step", verdict: "skipped", summary: result.detail });
    return [];
  }
  const summary = result.summary ?? `${step.name}: ${result.outcome}`;
  updateRun(runId, (fresh) => {
    const current = fresh.states[step.id];
    fresh.states[step.id] = { ...current, status: "done", outcome: result.outcome, ref: { ...current.ref, ...result.ref }, detail: truncateAtSentence(summary, 500), reasons: result.reasons, data: result.data ? { ...current.data, ...result.data } : current.data, awaitingPerson: false, finishedAt: timestamp };
  });
  if (!result.silent) {
    postMessage(run, { stepId: step.id, role: step.role, kind: "step", verdict: result.outcome, summary, reasons: result.reasons, evidence: result.evidence });
  }
  logger.info("workflow step end", { projectId: run.projectId, runId, stepId: step.id, outcome: result.outcome });
  const edge = result.outcome === "pass" ? undefined : step.loop?.[result.outcome];
  if (!edge) return [];
  if (state.rounds < edge.limit) return handBack(runId, step, edge.to, result.reasons ?? [summary]);
  return escalate(runId, step, edge.to, result.reasons ?? [summary], deps);
}

/** One hand-back per round with every reason, then the work runs again from the named step. */
function handBack(runId: string, step: StepDefinition, to: string, reasons: string[]): string[] {
  const run = updateRun(runId, (fresh) => {
    fresh.states[step.id].rounds += 1;
  })!;
  const target = run.steps.find((entry) => entry.id === to)!;
  postMessage(run, { stepId: step.id, role: step.role, kind: "handback", verdict: "request_changes", summary: `Sent back to ${target.name} (round ${run.states[step.id].rounds}).`, reasons });
  updateRun(runId, (fresh) => {
    for (const id of downstreamOf(fresh.steps, to)) {
      const state = fresh.states[id];
      fresh.states[id] = { ...emptyState(), attempts: state.attempts, rounds: state.rounds, data: { handBack: reasons } };
    }
  });
  return downstreamOf(run.steps, to);
}

interface Escalation {
  to: string;
  reasons: string[];
  decisionId: string;
}

/** Past the retry limit: the workflow owner decides, and the person is asked only when the owner escalates. */
async function escalate(runId: string, step: StepDefinition, to: string, reasons: string[], deps: WorkflowDeps): Promise<string[]> {
  const run = getRun(runId)!;
  const state = run.states[step.id];
  const retriedAlready = Boolean(state.data?.ownerRetried);
  let choice: OwnerChoice;
  try {
    choice = await (deps.ownerDecide ?? decideWithOwner)({ run, step, reasons, thread: threadContext(runId) }, deps);
  } catch (error) {
    logger.error("workflow owner decision failed", { projectId: run.projectId, runId, stepId: step.id, error: serializeError(error) });
    choice = { decision: "ask", summary: "The workflow owner could not decide." };
  }
  postMessage(run, { stepId: step.id, role: `${run.ownerRole} (owner)`, kind: "note", summary: `Retry limit reached. ${choice.decision}: ${choice.summary}` });
  if (choice.decision === "fail") return [];
  if (choice.decision === "retry" && !retriedAlready) {
    const reset = handBack(runId, step, to, reasons);
    updateRun(runId, (fresh) => {
      fresh.states[step.id].data = { ...fresh.states[step.id].data, ownerRetried: true };
    });
    return reset;
  }
  // The step's own question, answered in the same round, has the same key.
  const { item } = requestDecisionAgain({
    projectId: run.projectId,
    dedupeKey: `workflow:${runId}:${step.id}:${state.rounds}`,
    title: `A workflow keeps failing: ${run.title}`,
    question: `"${step.name}" has been sent back ${state.rounds} time${state.rounds === 1 ? "" : "s"} and still does not pass. Try once more?`,
    context: `${choice.summary}\n\nWhat is still wrong:\n${reasons.map((reason) => `- ${reason}`).join("\n")}`,
    options: [
      { id: "retry", label: "Try again", description: "Send it back one more time." },
      { id: "stop", label: "Stop", description: "End this workflow run as failed." }
    ],
    ruleId: "escalation",
    link: `/projects/${run.projectId}/workflows/${runId}`,
    action: { type: "workflow_step", runId, stepId: step.id }
  });
  updateRun(runId, (fresh) => {
    const current = fresh.states[step.id];
    fresh.states[step.id] = { ...current, status: "running", awaitingPerson: true, detail: "Waiting for your answer.", ref: { ...current.ref, decisionId: item.id }, data: { ...current.data, escalation: { to, reasons, decisionId: item.id } satisfies Escalation } };
  });
  return [];
}

async function continueEscalation(runId: string, step: StepDefinition, escalation: Escalation): Promise<string[]> {
  const answer = getAttentionItem(escalation.decisionId)?.decision?.answer;
  if (!answer) return [];
  if (answer.optionId === "retry") return handBack(runId, step, escalation.to, escalation.reasons);
  updateRun(runId, (run) => {
    const current = run.states[step.id];
    run.states[step.id] = { ...current, status: "done", outcome: "failed", awaitingPerson: false, detail: answeredSentence(answer, "stopped it"), finishedAt: new Date().toISOString(), data: { ...current.data, escalation: undefined } };
  });
  return [];
}

/** Works out the run's status from its steps and closes it when nothing is left to do. */
function settle(runId: string): void {
  const run = getRun(runId);
  if (!run || !ACTIVE_RUN.includes(run.status)) return;
  const states = run.steps.map((step) => run.states[step.id]);
  const open = states.filter((state) => !finished(state));
  if (open.length) {
    const running = states.filter((state) => state.status === "running");
    const status = running.length && running.every((state) => state.awaitingPerson) ? "waiting" : "running";
    if (status !== run.status) updateRun(runId, (fresh) => void (fresh.status = status));
    return;
  }
  const hasDependents = new Set(run.steps.flatMap((step) => step.needs));
  const failed = run.steps.some((step) => {
    const state = run.states[step.id];
    return state.skip === "blocked" || (!hasDependents.has(step.id) && state.status === "done" && state.outcome !== "pass");
  });
  finish(runId, failed ? "failed" : "completed");
}

function finish(runId: string, status: "completed" | "failed" | "cancelled"): void {
  const run = updateRun(runId, (fresh) => {
    fresh.status = status;
    fresh.finishedAt = new Date().toISOString();
  })!;
  const lines = run.steps.map((step) => {
    const state = run.states[step.id];
    return `${step.name}: ${state.status === "skipped" ? `skipped (${state.detail})` : (state.outcome ?? state.status)}`;
  });
  postMessage(run, { role: `${run.ownerRole} (owner)`, kind: "report", verdict: status === "completed" ? "pass" : "failed", summary: `${run.title} ${status}. Cost $${runCostUsd(run).toFixed(2)}. ${lines.join("; ")}.` });
  recordAutopilotEvent({ projectId: run.projectId, ruleId: "workflow", kind: "recorded", summary: `Workflow ${status}: ${run.title}`, outcome: lines.join("; "), refs: { workflowRunId: run.id } });
  emitWorkflowSignal({ kind: "workflow_finished", projectId: run.projectId, workflowRunId: run.id, templateKey: run.templateKey, status });
  logger.info("workflow run end", { projectId: run.projectId, runId, status });
}

/** Stops a run: no further step starts. Sessions and playbook runs already started are left to finish on their own. */
export function cancelRun(runId: string, userId: string): boolean {
  const run = getRun(runId);
  if (!run || !ACTIVE_RUN.includes(run.status)) return false;
  updateRun(runId, (fresh) => {
    for (const step of fresh.steps) {
      const state = fresh.states[step.id];
      if (!finished(state)) {
        const asked = state.ref?.decisionId ? getAttentionItem(state.ref.decisionId) : undefined;
        if (asked?.decision?.action.type === "workflow_step") withdrawDecisionItem(asked.id);
        fresh.states[step.id] = { ...state, status: "skipped", skip: "cancelled", detail: "The run was cancelled.", awaitingPerson: false };
      }
    }
  });
  finish(runId, "cancelled");
  logger.info("workflow run cancelled", { projectId: run.projectId, runId, userId });
  return true;
}
