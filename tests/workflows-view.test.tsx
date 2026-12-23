import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkflowGraph } from "@/app/components/workflows/workflow-graph";
import { builtinDefinition } from "@/lib/workflows/store";
import { createTokenAnimator, MOVE_MS } from "@/lib/workflows/view/controller";
import type { PlacedToken } from "@/lib/workflows/view/controller";
import { countsByStep, layoutGraph, MAX_TOKENS, replayRun, tokensForRun, tokensForRuns, TONES } from "@/lib/workflows/view/model";
import type { RunView, Token } from "@/lib/workflows/view/model";
import { diffTokens } from "@/lib/workflows/view/sequence";
import type { StepState, ThreadMessage } from "@/lib/workflows/types";

// Three reviews are enough for what these tests draw.
const OWN_REVIEWS = ["ux_review", "quality_manager_review"];
const steps = builtinDefinition("p-x", "change-delivery")!
  .steps.filter((step) => !OWN_REVIEWS.includes(step.id))
  .map((step) => ({ ...step, needs: step.needs.filter((need) => !OWN_REVIEWS.includes(need)) }));
const graph = layoutGraph(steps);

function run(states: Record<string, Partial<StepState>>, extra: Partial<RunView> = {}): RunView {
  return {
    id: "wr-1",
    title: "Tidy the dispatcher",
    status: "running",
    steps,
    updatedAt: new Date().toISOString(),
    states: Object.fromEntries(steps.map((step) => [step.id, { status: "waiting", attempts: 0, rounds: 0, ...states[step.id] } as StepState])),
    ...extra
  };
}

const done: Partial<StepState> = { status: "done", outcome: "pass", finishedAt: new Date().toISOString() };
const running: Partial<StepState> = { status: "running" };
const upToChecks = { plan: done, plan_review: done, approval: done, develop: done, checks: done };
const reviewing = run({ ...upToChecks, architect_review: running, security_review: running, quality_review: running });
const joining = run({ ...upToChecks, architect_review: done, security_review: running, quality_review: done });
const accepted = run({ ...upToChecks, architect_review: done, security_review: done, quality_review: done, acceptance: running });
const handedBack = run({ ...upToChecks, develop: { status: "running", data: { handBack: ["Add a test"] } }, checks: {}, acceptance: { rounds: 1 } });

const summary = (tokens: Token[]) => tokens.map((token) => `${token.stepId}:${token.tone}`);

describe("run state to tokens", () => {
  it("places and colours tokens: working, join wait, person, queued, failed, gone", () => {
    expect(summary(tokensForRun(reviewing))).toEqual(["architect_review:working", "security_review:working", "quality_review:working"]);
    expect(summary(tokensForRun(joining))).toEqual(["security_review:working", "acceptance:join"]);
    expect(tokensForRun(joining)[1].reason).toBe("2 of 3 inputs are in.");
    expect(summary(tokensForRun(run({ ...upToChecks, approval: { status: "running", awaitingPerson: true } })))).toContain("approval:person");
    expect(summary(tokensForRun(run({})))).toEqual(["plan:queued"]);
    const failed = run({ plan: { status: "done", outcome: "failed" } }, { status: "failed", finishedAt: new Date().toISOString() });
    expect(summary(tokensForRun(failed))).toEqual(["plan:failed"]);
    expect(tokensForRun(failed, Date.now() + 2 * 3_600_000)).toEqual([]);
    expect(tokensForRun(run({}, { status: "completed" }))).toEqual([]);
    expect(TONES.person.color).toContain("warning");
    expect(TONES.failed.color).toContain("danger");
  });

  it("caps the tokens and counts them per step", () => {
    const many = Array.from({ length: 400 }, (_, index) => run({ develop: running }, { id: `wr-${index}` }));
    expect(tokensForRuns(many)).toHaveLength(MAX_TOKENS);
    expect(countsByStep(steps, [joining]).security_review.working).toBe(1);
    expect(countsByStep(steps, [joining]).acceptance.waiting).toBe(1);
    expect(countsByStep(steps, [joining]).checks.doneToday).toBe(1);
  });

  it("replays a finished run from its thread, including a hand-back", () => {
    const message = (seq: number, stepId: string, kind: ThreadMessage["kind"] = "step"): ThreadMessage => ({ id: `${seq}`, runId: "wr-1", projectId: "p-x", seq, stepId, role: "x", kind, verdict: "pass", summary: "", createdAt: "" });
    const thread = [message(1, "plan"), message(2, "plan_review"), message(3, "approval"), message(4, "develop"), message(5, "acceptance", "handback")];
    const finished = run({}, { status: "completed" });
    expect(summary(tokensForRun(replayRun(finished, thread, 3)))).toEqual(["develop:working"]);
    expect(replayRun(finished, thread, 4).states.develop.status).toBe("done");
    expect(replayRun(finished, thread, 4).states.checks.status).toBe("running");
  });
});

describe("transitions", () => {
  it("merges tokens at a join", () => {
    const transitions = diffTokens(tokensForRun(reviewing), tokensForRun(accepted), graph);
    expect(transitions.map((entry) => `${entry.kind}:${entry.token.stepId}`)).toEqual(["move:acceptance", "exit:security_review", "exit:quality_review"]);
    expect(transitions[1]).toMatchObject({ to: "acceptance" });
  });

  it("slides back along the hand-back edge with the reason", () => {
    const [transition] = diffTokens(tokensForRun(accepted), tokensForRun(handedBack), graph);
    expect(transition).toMatchObject({ kind: "handback", from: "acceptance", token: { stepId: "develop", reason: "Add a test" } });
  });
});

describe("animation", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function animator(options: { reduced?: boolean; hidden?: () => boolean } = {}) {
    const frames: PlacedToken[][] = [];
    const instance = createTokenAnimator({ graph, onFrame: (tokens) => frames.push(tokens), reducedMotion: () => Boolean(options.reduced), hidden: options.hidden });
    return { instance, frames, at: () => frames.at(-1)!.map((token) => token.at) };
  }

  it("moves from the old step to the new one, then settles and leaves no timer", () => {
    const { instance, frames } = animator();
    instance.update(tokensForRun(accepted));
    instance.update(tokensForRun(handedBack));
    expect(frames.at(-1)![0]).toMatchObject({ at: "acceptance", moving: "handback" });
    vi.advanceTimersByTime(30);
    expect(frames.at(-1)![0]).toMatchObject({ at: "develop", moving: "handback" });
    vi.advanceTimersByTime(MOVE_MS);
    expect(frames.at(-1)![0].moving).toBeUndefined();
    expect(instance.pendingTimers()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("changes state without motion when reduced motion is asked for", () => {
    const { instance, at } = animator({ reduced: true });
    instance.update(tokensForRun(accepted));
    instance.update(tokensForRun(handedBack));
    expect(at()).toEqual(["develop"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing while hidden and catches up without animating", () => {
    let hidden = false;
    const { instance, frames, at } = animator({ hidden: () => hidden });
    instance.update(tokensForRun(reviewing));
    hidden = true;
    instance.update(tokensForRun(joining));
    expect(frames).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    hidden = false;
    instance.update(tokensForRun(accepted));
    expect(at()).toEqual(["acceptance"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its timers when disposed and ignores later updates", () => {
    const { instance, frames } = animator();
    instance.update(tokensForRun(accepted));
    instance.update(tokensForRun(handedBack));
    instance.dispose();
    expect(vi.getTimerCount()).toBe(0);
    const count = frames.length;
    instance.update(tokensForRun(accepted));
    vi.runAllTimers();
    expect(frames).toHaveLength(count);
  });
});

describe("the drawn graph", () => {
  const tokens = tokensForRun(joining).map((token) => ({ ...token, at: token.stepId }));

  it("labels every token and lists the same information as text", () => {
    const html = renderToStaticMarkup(<WorkflowGraph name="Change delivery" steps={steps} tokens={tokens} projectId="p-x" />);
    expect(html).toContain('aria-label="Tidy the dispatcher: working at Security review"');
    expect(html).toContain('aria-label="Change delivery: work in progress"');
    expect(html).toMatch(/<li>.*Security review.*working/);
    expect(html).toContain("/projects/p-x/workflows/wr-1");
    expect(html).toContain("transition:");
  });

  it("has no transition or pulse when motion is reduced", () => {
    const html = renderToStaticMarkup(<WorkflowGraph name="Change delivery" steps={steps} tokens={tokens} projectId="p-x" still />);
    expect(html).not.toContain("transition:");
    expect(html).not.toContain("animate-pulse");
  });
});
