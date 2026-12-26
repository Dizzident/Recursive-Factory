/**
 * Change delivery as a workflow run: one run per dispatched batch, or per session a person started. The dispatcher and
 * finished-work entry points come through here; the steps (lib/workflows/steps/delivery.ts) call their phases.
 */
import { titleOfBatch } from "@/lib/autonomy/dispatcher";
import type { DispatchDeps, DispatchResult } from "@/lib/autonomy/dispatcher";
import { MAX_TEXT } from "@/lib/autonomy/turns";
import type { CheckoutInspection, FinishedTurn, FinishedWorkDeps, FinishedWorkResult } from "@/lib/autonomy/finished-work";
import { getAttentionItem, findDecisionByKey, getSessionById, listAllProjects, listSessionsForProject } from "@/lib/mock-db";
import { REVIEW_METHOD } from "@/lib/playbooks/review-reuse";
import { redactText } from "@/lib/playbooks/text";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import { advanceRun, isAdvancing, resetFrom, startRun } from "@/lib/workflows/engine";
import { listWorkflowRunsForSession } from "@/lib/mock-db";
import { releasePlanningClaims } from "@/lib/workflows/planning-claims";
import { builtinDefinition, getDefinition, updateRun } from "@/lib/workflows/store";
import { postMessage } from "@/lib/workflows/thread";
import { CHANGE_DELIVERY } from "@/lib/workflows/templates";
import { ACTIVE_RUN } from "@/lib/workflows/types";
import type { ImprovementTask, Session } from "@/lib/types";
import type { StepState, WorkflowDefinition, WorkflowRun } from "@/lib/workflows/types";

/** What one call into the delivery pipeline shares with its steps. */
export interface DeliveryBag extends Record<string, unknown> {
  launch?: { tasks: ImprovementTask[]; hooks: { onSessionCreated?: () => void } };
  launchResult?: DispatchResult;
  turn?: FinishedTurn;
  turnResult?: FinishedWorkResult;
  inspection?: CheckoutInspection;
  change?: Promise<ChangeSet | undefined>;
  error?: unknown;
}

const REQUIRED_STEPS = ["plan", "approval", "develop", "checks", "acceptance"];
const BEFORE_DEVELOP = ["plan", "plan_review", "approval"];

/** The project's delivery workflow. Switched off or unusable, the built-in one applies, so no review is ever lost. */
export function deliveryDefinition(projectId: string): WorkflowDefinition {
  const stored = getDefinition(projectId, CHANGE_DELIVERY)!;
  const usable = stored.enabled && REQUIRED_STEPS.every((id) => stored.steps.some((step) => step.id === id));
  return usable ? stored : builtinDefinition(projectId, CHANGE_DELIVERY)!;
}

let launches = 0;

export async function launchDelivery(projectId: string, tasks: ImprovementTask[], deps: DispatchDeps, hooks: { onSessionCreated?: () => void }): Promise<DispatchResult> {
  const taskIds = tasks.map((task) => task.id);
  launches += 1;
  const { run } = startRun({
    definition: deliveryDefinition(projectId),
    trigger: { kind: "dispatch", key: `dispatch:${taskIds.join(",")}:${Date.now().toString(36)}:${launches}` },
    title: titleOfBatch(tasks),
    subject: { taskIds }
  });
  const bag: DeliveryBag = { launch: { tasks, hooks } };
  try {
    await advanceRun(run.id, { bag, deps: { dispatch: deps, owner: deps.owner } });
  } finally {
    // Held from the plan step through the owners' review and any revision.
    releasePlanningClaims(run.id);
  }
  if (bag.error) throw bag.error;
  return bag.launchResult ?? { status: "failed", reason: "The batch could not be started.", taskIds, code: "failures" };
}

export function deliveryRunsFor(sessionId: string): WorkflowRun[] {
  return listWorkflowRunsForSession(CHANGE_DELIVERY, sessionId);
}

const skipped = (detail: string): Partial<StepState> => ({ status: "skipped", skip: "not_needed", detail });

/** The session's running delivery run, or one that starts at the developer step (manual and older sessions). */
export function ensureDeliveryRun(session: Session, trigger: "manual" | "upgrade" = "manual"): WorkflowRun {
  const runs = deliveryRunsFor(session.id);
  const active = runs.find((run) => ACTIVE_RUN.includes(run.status));
  if (active) return active;
  const planDecision = findDecisionByKey(session.projectId, `plan:${session.id}`);
  const awaitingPlan = session.status === "approved" && planDecision?.status === "open";
  const preset: Record<string, Partial<StepState>> = Object.fromEntries(BEFORE_DEVELOP.map((id) => [id, skipped("Planned before this run started.")]));
  if (awaitingPlan) {
    preset.approval = { status: "running", attempts: 1, awaitingPerson: true, ref: { decisionId: planDecision.id } };
  }
  if (session.status === "executing") {
    preset.develop = { status: "running", attempts: 1, ref: { sessionId: session.id } };
  }
  const { run } = startRun({
    definition: deliveryDefinition(session.projectId),
    trigger: { kind: trigger, key: `session:${session.id}:${runs.length + 1}` },
    // Redacted before it is cut: a secret cut in half is no longer recognised.
    title: redactText((session.initialPrompt.split("\n").find((line) => line.trim()) ?? session.id).replace(/^#+\s*/, "")).slice(0, 80),
    subject: { sessionId: session.id, taskIds: session.dispatchedTaskIds },
    preset
  });
  return run;
}

/** Records the developer's report, rewinds the run to the checks and lets the reviews and acceptance run. */
export async function evaluateDeliveryTurn(sessionId: string, turn: FinishedTurn, deps: FinishedWorkDeps): Promise<FinishedWorkResult> {
  const session = getSessionById(sessionId)!;
  const found = ensureDeliveryRun(session);
  if (isAdvancing(found.id)) return { action: "skipped", reason: "already being checked" };

  const newTurn = found.states.checks?.data?.turn !== turn.endedAt;
  // The same turn again after an interruption: reviews that already finished are kept, not paid for twice. Not those of an
  // earlier way of reviewing, which start over with the checks. The checks step writes the present one before any review
  // starts, so this happens once, however often the app stops after that.
  const sameMethod = found.states.checks?.data?.method === REVIEW_METHOD;
  const resume = !newTurn && sameMethod && found.states.acceptance.status !== "done";
  if (resume) {
    updateRun(found.id, (run) => {
      for (const step of run.steps) {
        const state = run.states[step.id];
        if (step.id === "checks" || step.id === "acceptance" || state.skip === "blocked" || (step.uses === "delivery.owner_review" && state.status !== "done")) {
          run.states[step.id] = { status: "waiting", attempts: state.attempts, rounds: state.rounds, data: step.id === "checks" ? state.data : undefined };
        }
      }
      run.status = "running";
    });
  } else {
    resetFrom(found.id, "checks");
  }
  updateRun(found.id, (run) => {
    for (const id of [...BEFORE_DEVELOP, "develop"]) {
      const state = run.states[id];
      if (state && state.status !== "done" && state.status !== "skipped") {
        run.states[id] = { ...state, status: "done", outcome: "pass", awaitingPerson: false, finishedAt: new Date().toISOString() };
      }
    }
  });
  if (newTurn) {
    const reply = session.agentTurn?.endedAt === turn.endedAt ? session.agentTurn.replyText : undefined;
    // An older turn stored only its cut end: a secret cut in half there is no longer recognised, so it is not shown.
    const stored = turn.lastText ?? "";
    const fallback = stored.length < MAX_TEXT ? redactText(stored.trim()).slice(-2000) : "";
    postMessage(found, {
      stepId: "develop",
      role: `developer (${sessionId})`,
      kind: "step",
      verdict: "pass",
      summary: reply || fallback || "Finished the turn.",
      evidence: [{ label: `Session ${sessionId}`, href: `/projects/${session.projectId}/sessions/${sessionId}` }]
    });
  }
  const bag: DeliveryBag = { turn };
  await advanceRun(found.id, { bag, deps: { finishedWork: deps, owner: deps.owner } });
  if (bag.error) throw bag.error;
  return bag.turnResult ?? { action: "skipped", reason: "already being checked" };
}

/**
 * Attaches sessions that were in progress before workflows existed to a delivery run at their current step. Idempotent.
 * Sessions still being refined have no step yet and are attached when their work is first evaluated.
 */
export function attachInFlightSessions(): number {
  let attached = 0;
  for (const project of listAllProjects()) {
    for (const session of listSessionsForProject(project.id)) {
      const integrating = ["queued", "merging", "conflict", "checks_failed", "changes_requested", "awaiting_review"].includes(session.integrationState?.status ?? "");
      const planDecision = findDecisionByKey(project.id, `plan:${session.id}`);
      const planPending = session.status === "approved" && (Boolean(session.autoStart) || (planDecision && getAttentionItem(planDecision.id)?.status === "open"));
      if (!(session.status === "executing" || planPending || integrating)) continue;
      if (deliveryRunsFor(session.id).length) continue;
      const run = ensureDeliveryRun(session, "upgrade");
      if (integrating && session.status === "completed") {
        updateRun(run.id, (fresh) => {
          for (const step of fresh.steps) {
            if (step.id !== "integrate" && step.id !== "report") fresh.states[step.id] = { ...fresh.states[step.id], status: "skipped", skip: "not_needed", detail: "Done before this run started." };
          }
        });
      }
      attached += 1;
    }
  }
  return attached;
}
