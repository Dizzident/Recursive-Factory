import { describe, expect, it, vi } from "vitest";

import { answerDecision } from "@/lib/autonomy/decisions";
import { listAttentionItems, recordClaudeUsage } from "@/lib/mock-db";
import { advanceRun, cancelRun, startRun } from "@/lib/workflows/engine";
import { getRun, listRuns, updateRun } from "@/lib/workflows/store";
import { listThread, postMessage, threadContext } from "@/lib/workflows/thread";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { PROJECT } from "./autonomy-helpers";
import { approve, changes, customDefinition, installOwners, ownerVerdicts, reviewLoopSteps } from "./workflows-helpers";

const admin = { id: "u-admin", role: "admin" as const };

function begin(limit = 2, key = "k1") {
  installOwners();
  return startRun({ definition: customDefinition(reviewLoopSteps(limit)), trigger: { kind: "manual", key }, title: "Test run" }).run;
}

describe("running a workflow", () => {
  it("runs independent steps in parallel, joins after both and completes", async () => {
    const run = begin();
    let active = 0;
    let peak = 0;
    const oneShot = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return { ok: true as const, text: JSON.stringify(approve()), costUsd: 0.01 };
    };
    const done = (await advanceRun(run.id, { deps: { owner: { oneShot } } }))!;
    expect(done.status).toBe("completed");
    expect(peak).toBe(2);
    const order = listThread(run.id).filter((message) => message.kind === "step").map((message) => message.stepId);
    expect(order[0]).toBe("prepare");
    expect(order.slice(3)).toEqual(["combine", "ship"]);
    expect(listThread(run.id).at(-1)).toMatchObject({ kind: "report", verdict: "pass" });
  });

  it("waits for every input of a join, including one that failed", async () => {
    const run = begin();
    const oneShot = async (input: ClaudeOneShotInput) => {
      if ((input.systemPrompt ?? "").includes("docs/security/")) throw new Error("boom");
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ok: true as const, text: JSON.stringify(approve()), costUsd: 0.01 };
    };
    const done = (await advanceRun(run.id, { deps: { owner: { oneShot } } }))!;
    expect(done.states.architect.outcome).toBe("pass");
    expect(done.states.combine.outcome).not.toBe("pass");
    expect(done.states.ship).toMatchObject({ status: "skipped", skip: "blocked" });
    expect(done.status).toBe("failed");
  });

  it("sends one hand-back per round with every reviewer's reasons and tries again", async () => {
    const run = begin();
    let round = 0;
    const oneShot = ownerVerdicts({ architect: () => (round++ < 1 ? changes("Split the module") : approve()), security: () => (round < 2 ? changes("Check the role") : approve()) });
    const done = (await advanceRun(run.id, { deps: { owner: { oneShot } } }))!;
    expect(done.status).toBe("completed");
    const handBacks = listThread(run.id).filter((message) => message.kind === "handback");
    expect(handBacks).toHaveLength(1);
    expect(handBacks[0].reasons?.join("|")).toMatch(/Split the module.*Check the role/);
    expect(done.states.combine.rounds).toBe(1);
    expect(done.states.prepare.attempts).toBe(2);
  });

  it("gives the retry limit to the owner, and asks the person only when the owner escalates", async () => {
    const run = begin(1);
    const oneShot = ownerVerdicts({ architect: () => changes("Still wrong"), security: () => approve() });
    const ownerDecide = vi.fn(async () => ({ decision: "ask" as const, summary: "A person should choose." }));
    const waiting = (await advanceRun(run.id, { deps: { owner: { oneShot }, ownerDecide } }))!;
    expect(ownerDecide).toHaveBeenCalledTimes(1);
    expect(waiting.status).toBe("waiting");
    const [decision] = listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");
    expect(decision.decision?.action).toEqual({ type: "workflow_step", runId: run.id, stepId: "combine" });
    await answerDecision({ itemId: decision.id, user: admin, optionId: "stop" });
    await advanceRun(run.id);
    expect(getRun(run.id)?.status).toBe("failed");
  });

  it("lets the owner retry once without asking anyone, or end the run", async () => {
    const run = begin(0);
    const oneShot = ownerVerdicts({ architect: () => changes("No"), security: () => approve() });
    const ownerDecide = vi.fn(async () => ({ decision: "retry" as const, summary: "Once more." }));
    await advanceRun(run.id, { deps: { owner: { oneShot }, ownerDecide } });
    // One owner retry, then the person: the owner cannot loop forever.
    expect(getRun(run.id)?.status).toBe("waiting");
    expect(ownerDecide).toHaveBeenCalledTimes(2);

    const second = begin(0, "k2");
    await advanceRun(second.id, { deps: { owner: { oneShot }, ownerDecide: async () => ({ decision: "fail", summary: "Not worth it." }) } });
    expect(getRun(second.id)?.status).toBe("failed");
  });

  it("resumes a step that was running when the process stopped, without a second run for the occurrence", async () => {
    const run = begin();
    updateRun(run.id, (fresh) => {
      fresh.states.prepare = { status: "done", outcome: "pass", attempts: 1, rounds: 0 };
      fresh.states.architect = { status: "running", attempts: 1, rounds: 0 };
    });
    const seen: ClaudeOneShotInput[] = [];
    const deps = { owner: { oneShot: ownerVerdicts({ architect: approve, security: approve }, seen) } };
    const done = (await advanceRun(run.id, { deps }))!;
    expect(done.status).toBe("completed");
    expect(done.states.architect.attempts).toBe(1);
    expect(seen).toHaveLength(2);
    await advanceRun(run.id, { deps });
    expect(seen).toHaveLength(2);
    expect(startRun({ definition: customDefinition(reviewLoopSteps(2)), trigger: { kind: "manual", key: "k1" }, title: "again" })).toMatchObject({ created: false });
    expect(listRuns(PROJECT)).toHaveLength(1);
  });

  it("stops paid steps when the run's budget is used up", async () => {
    const run = begin();
    updateRun(run.id, (fresh) => void (fresh.budgetUsd = 0.5));
    updateRun(run.id, (fresh) => void (fresh.subject.sessionId = "s-budget"));
    recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 1, refId: "s-budget" });
    const seen: ClaudeOneShotInput[] = [];
    const done = (await advanceRun(run.id, { deps: { owner: { oneShot: ownerVerdicts({ architect: approve, security: approve }, seen) } } }))!;
    expect(seen).toHaveLength(0);
    expect(done.status).toBe("failed");
  });

  it("can be cancelled; nothing further starts", async () => {
    const run = begin();
    expect(cancelRun(run.id, admin.id)).toBe(true);
    const seen: ClaudeOneShotInput[] = [];
    await advanceRun(run.id, { deps: { owner: { oneShot: ownerVerdicts({ architect: approve }, seen) } } });
    expect(seen).toHaveLength(0);
    expect(getRun(run.id)?.status).toBe("cancelled");
    expect(cancelRun(run.id, admin.id)).toBe(false);
  });
});

describe("the run thread", () => {
  it("is ordered, redacted, and shows a step only what came before it", async () => {
    const run = begin();
    postMessage(run, { role: "developer", kind: "step", summary: "Used token=abc123secret to test; mail me at a@example.com" });
    postMessage(run, { role: "Architect", kind: "handback", summary: "Back.", reasons: ["Add a test"] });
    postMessage(run, { role: "Security", kind: "step", summary: "Later note." });
    const thread = listThread(run.id);
    expect(thread.map((message) => message.seq)).toEqual([1, 2, 3]);
    expect(thread[0].summary).not.toMatch(/abc123secret|a@example\.com/);
    expect(threadContext(run.id, 3)).toContain("Add a test");
    expect(threadContext(run.id, 3)).not.toContain("Later note");
  });

  it("keeps the newest messages and hand-back reasons when it has to cut", () => {
    const run = begin();
    postMessage(run, { role: "Architect", kind: "handback", summary: "Back.", reasons: ["Keep me"] });
    for (let index = 0; index < 20; index += 1) postMessage(run, { role: "developer", kind: "step", summary: `note ${index} ${"x".repeat(200)}` });
    const context = threadContext(run.id, undefined, 1000);
    expect(context).toContain("Keep me");
    expect(context).toContain("note 19");
    expect(context).not.toContain("note 0 ");
    expect(context).toMatch(/earlier message\(s\) omitted/);
    expect(context.length).toBeLessThan(1200);
  });

  it("gives a later step the earlier steps' words", async () => {
    const run = begin();
    const seen: ClaudeOneShotInput[] = [];
    await advanceRun(run.id, { deps: { owner: { oneShot: ownerVerdicts({ architect: approve, security: approve }, seen) } } });
    expect(seen).toHaveLength(2);
    for (const input of seen) expect(input.prompt).toContain("developer [pass]:");
  });
});
