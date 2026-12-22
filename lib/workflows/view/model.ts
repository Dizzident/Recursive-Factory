/** Run state to graph positions, token places and colours. Pure and client-safe. */
import type { StepDefinition, StepState, ThreadMessage, WorkflowRun } from "@/lib/workflows/types";

export const MAX_TOKENS = 300;
/** A failed run stays on the graph this long before it leaves. */
export const FAILED_VISIBLE_MS = 60 * 60_000;

export type TokenTone = "queued" | "working" | "join" | "person" | "failed";

export const TONES: Record<TokenTone, { color: string; symbol: string; label: string; pulse: boolean }> = {
  queued: { color: "var(--color-muted)", symbol: "○", label: "queued", pulse: false },
  working: { color: "var(--color-accent)", symbol: "▶", label: "working", pulse: true },
  join: { color: "var(--color-accentAlt)", symbol: "⧗", label: "waiting for the other inputs", pulse: false },
  person: { color: "var(--color-warning)", symbol: "?", label: "waiting for you", pulse: false },
  failed: { color: "var(--color-danger)", symbol: "✕", label: "failed", pulse: false }
};

export interface Token {
  id: string;
  runId: string;
  stepId: string;
  /** Short text on the token. */
  label: string;
  title: string;
  stepName: string;
  tone: TokenTone;
  /** Hand-back reasons or what is being waited for, shown on hover. */
  reason?: string;
  /** Hand-back rounds of the run; a rise means work slid back. */
  rounds: number;
}

export interface GraphNode {
  id: string;
  name: string;
  role: string;
  column: number;
  row: number;
  slot: boolean;
}

export interface Graph {
  nodes: GraphNode[];
  edges: Array<{ from: string; to: string; back: boolean }>;
  columns: number;
  rows: number;
}

/** Columns by the longest path from a root; hand-back edges run backwards. */
export function layoutGraph(steps: readonly StepDefinition[]): Graph {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const depth = new Map<string, number>();
  const depthOf = (id: string, trail = new Set<string>()): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (trail.has(id)) return 0;
    trail.add(id);
    const value = Math.max(0, ...(byId.get(id)?.needs ?? []).map((need) => depthOf(need, trail) + 1));
    depth.set(id, value);
    return value;
  };
  const used = new Map<number, number>();
  const nodes = steps.map((step) => {
    const column = depthOf(step.id);
    const row = used.get(column) ?? 0;
    used.set(column, row + 1);
    return { id: step.id, name: step.name, role: step.role, column, row, slot: Boolean(step.slot) };
  });
  const edges = [
    ...steps.flatMap((step) => step.needs.map((need) => ({ from: need, to: step.id, back: false }))),
    ...steps.flatMap((step) => Object.values(step.loop ?? {}).map((edge) => ({ from: step.id, to: edge!.to, back: true })))
  ];
  return { nodes, edges, columns: Math.max(0, ...nodes.map((node) => node.column)) + 1, rows: Math.max(0, ...used.values()) };
}

export type RunView = Pick<WorkflowRun, "id" | "title" | "status" | "steps" | "states" | "updatedAt" | "finishedAt">;

const isFinished = (state: StepState) => state.status === "done" || state.status === "skipped";

/** Where a run's work is now. A completed or cancelled run has left the graph. */
export function tokensForRun(run: RunView, now: number = Date.now()): Token[] {
  if (run.status === "completed" || run.status === "cancelled") return [];
  const label = run.title.length > 24 ? `${run.title.slice(0, 23)}…` : run.title;
  const rounds = Math.max(0, ...run.steps.map((step) => run.states[step.id].rounds));
  const token = (step: StepDefinition, tone: TokenTone, reason?: string): Token => ({
    id: `${run.id}:${step.id}`,
    runId: run.id,
    stepId: step.id,
    stepName: step.name,
    label,
    title: run.title,
    tone,
    reason: reason ?? run.states[step.id].data?.handBack?.toString(),
    rounds
  });

  if (run.status === "failed") {
    if (now - Date.parse(run.finishedAt ?? run.updatedAt) > FAILED_VISIBLE_MS) return [];
    const failed = run.steps.find((step) => run.states[step.id].status === "done" && run.states[step.id].outcome !== "pass") ?? run.steps.find((step) => run.states[step.id].skip === "blocked");
    return failed ? [token(failed, "failed", run.states[failed.id].detail)] : [];
  }

  const tokens: Token[] = [];
  for (const step of run.steps) {
    const state = run.states[step.id];
    if (state.status === "running") tokens.push(token(step, state.awaitingPerson ? "person" : "working", state.detail));
  }
  for (const step of run.steps) {
    const state = run.states[step.id];
    if (state.status !== "waiting" || step.needs.length < 2) continue;
    const ready = step.needs.filter((need) => isFinished(run.states[need])).length;
    if (ready > 0 && ready < step.needs.length) tokens.push(token(step, "join", `${ready} of ${step.needs.length} inputs are in.`));
  }
  if (!tokens.length) {
    const next = run.steps.find((step) => run.states[step.id].status === "waiting" && step.needs.every((need) => isFinished(run.states[need])));
    if (next) tokens.push(token(next, "queued"));
  }
  return tokens;
}

export function tokensForRuns(runs: readonly RunView[], now: number = Date.now()): Token[] {
  return runs.flatMap((run) => tokensForRun(run, now)).slice(0, MAX_TOKENS);
}

export interface StepCounts {
  queued: number;
  working: number;
  waiting: number;
  doneToday: number;
}

export function countsByStep(steps: readonly StepDefinition[], runs: readonly RunView[], now: number = Date.now()): Record<string, StepCounts> {
  const counts = Object.fromEntries(steps.map((step) => [step.id, { queued: 0, working: 0, waiting: 0, doneToday: 0 }]));
  const today = new Date(now).toISOString().slice(0, 10);
  for (const token of tokensForRuns(runs, now)) {
    const entry = counts[token.stepId];
    if (!entry) continue;
    if (token.tone === "queued") entry.queued += 1;
    else if (token.tone === "working") entry.working += 1;
    else if (token.tone !== "failed") entry.waiting += 1;
  }
  for (const run of runs) {
    for (const [stepId, state] of Object.entries(run.states)) {
      if (counts[stepId] && state.status === "done" && state.finishedAt?.startsWith(today)) counts[stepId].doneToday += 1;
    }
  }
  return counts;
}

/** The run as it looked after its first `upTo` thread messages, for replaying a finished run. */
export function replayRun(run: RunView, thread: readonly ThreadMessage[], upTo: number): RunView {
  const states: Record<string, StepState> = Object.fromEntries(run.steps.map((step) => [step.id, { status: "waiting", attempts: 0, rounds: 0 } satisfies StepState]));
  const downstream = (id: string): string[] => [id, ...run.steps.filter((step) => step.needs.includes(id)).flatMap((step) => downstream(step.id))];
  for (const message of thread.slice(0, upTo)) {
    const state = message.stepId ? states[message.stepId] : undefined;
    if (!state) continue;
    if (message.kind === "handback") {
      const step = run.steps.find((entry) => entry.id === message.stepId)!;
      const to = step.loop?.request_changes?.to ?? step.loop?.failed?.to ?? step.loop?.escalate?.to;
      const rounds = state.rounds + 1;
      for (const id of to ? downstream(to) : []) states[id] = { status: "waiting", attempts: 0, rounds: states[id].rounds };
      states[step.id].rounds = rounds;
    } else if (message.kind === "step") {
      states[message.stepId!] = message.verdict === "skipped" ? { ...state, status: "skipped", skip: "not_needed" } : { ...state, status: "done", outcome: message.verdict ?? "pass" };
    }
  }
  const done = upTo >= thread.length;
  const next = run.steps.find((step) => states[step.id].status === "waiting" && step.needs.every((need) => isFinished(states[need])));
  if (next && !done) states[next.id] = { ...states[next.id], status: "running" };
  return { ...run, states, status: done ? run.status : "running" };
}
