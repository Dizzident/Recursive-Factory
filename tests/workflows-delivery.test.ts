/** The existing autonomy, owner, integration and parallel suites run through the engine unchanged; these pin the run itself. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { answerDecision } from "@/lib/autonomy/decisions";
import { launchBatch } from "@/lib/autonomy/dispatcher";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { createImprovementTaskFromPlaybook, getSessionById, listAttentionItems, recordAgentTurn, transitionSessionStatus } from "@/lib/mock-db";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import { attachInFlightSessions, deliveryDefinition, deliveryRunsFor } from "@/lib/workflows/delivery";
import { getDefinition, saveDefinition, updateRun } from "@/lib/workflows/store";
import { listThread } from "@/lib/workflows/thread";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";
import { approve, changes, installOwners, ownerVerdicts } from "./workflows-helpers";

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
const change = (...files: string[]) => async (): Promise<ChangeSet> => ({ files, diffs: {} });
const plan = (extra: Record<string, unknown> = {}) => async () =>
  ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Edit lib/a.ts"], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [], ...extra }) }) as never;
const task = (title: string) => createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${title.length}`, title, detail: "d", recommendation: title })!;
const finishTurn = (sessionId: string, lastText = "All done.") => recordAgentTurn(sessionId, { state: "idle", endedAt: new Date(Date.now() + Math.random() * 1000).toISOString(), subtype: "success", lastText });

const statuses = (sessionId: string) => {
  const run = deliveryRunsFor(sessionId)[0];
  return Object.fromEntries(run.steps.map((step) => [step.id, run.states[step.id].outcome ?? run.states[step.id].status]));
};

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  startAgent.mockClear();
});

const deps = (oneShot: (input: ClaudeOneShotInput) => Promise<never> | Promise<unknown>, files: string[] = ["lib/mock-db.ts", "Dockerfile"]) => ({
  runner: fakeRunner().runner,
  hasScript: () => true,
  startAgent: startAgent as never,
  owner: { change: change(...files), oneShot: oneShot as never, repoRoot: "/nonexistent" }
});

describe("change delivery as a workflow", () => {
  it("records one run per dispatched batch, from the plan to acceptance", async () => {
    installOwners();
    const result = await launchBatch(PROJECT, [task("Tidy lib/a.ts")], { planRunner: plan(), startAgent: startAgent as never });
    expect(result).toMatchObject({ status: "dispatched", plan: "approved" });
    const sessionId = (result as { sessionId: string }).sessionId;
    expect(statuses(sessionId)).toMatchObject({ plan: "pass", plan_review: "skipped", approval: "pass", develop: "running", checks: "waiting" });

    transitionSessionStatus(sessionId, "executing");
    finishTurn(sessionId);
    await evaluateFinishedSession(sessionId, deps(ownerVerdicts({ architect: approve, security: approve })));
    expect(statuses(sessionId)).toEqual({
      plan: "pass",
      plan_review: "skipped",
      approval: "pass",
      develop: "pass",
      checks: "pass",
      architect_review: "pass",
      security_review: "pass",
      quality_review: "skipped",
      acceptance: "pass",
      integrate: expect.any(String),
      report: expect.any(String)
    });
    expect(getSessionById(sessionId)?.status).toBe("completed");
    const thread = listThread(deliveryRunsFor(sessionId)[0].id);
    expect(thread.map((message) => message.stepId)).toEqual(expect.arrayContaining(["plan", "develop", "checks", "architect_review", "security_review", "acceptance"]));
  });

  it("reads an owner's objection however the reviews are wired", async () => {
    installOwners();
    const current = getDefinition(PROJECT, "change-delivery")!;
    // Saved directly, past the decision a person would be asked for.
    const steps = current.steps.map((step) =>
      step.id === "security_review" ? { ...step, needs: ["checks", "architect_review"] } : step.id === "acceptance" ? { ...step, needs: ["security_review", "quality_review"] } : step
    );
    expect(saveDefinition({ ...current, steps }, "test", "rewired").ok).toBe(true);
    try {
      const session = executingSession();
      const result = await evaluateFinishedSession(session.id, deps(ownerVerdicts({ architect: () => changes("Add the upgrade step"), security: approve })));
      expect(result).toMatchObject({ action: "owner_changes_requested", reasons: ["Architect: Add the upgrade step"] });
      expect(getSessionById(session.id)?.status).not.toBe("completed");
    } finally {
      saveDefinition({ ...getDefinition(PROJECT, "change-delivery")!, steps: current.steps }, "test", "restored");
    }
  });

  it("runs the reviews side by side and hands back once with all reasons; the developer's next turn goes through again", async () => {
    installOwners();
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, deps(ownerVerdicts({ architect: () => changes("Add the upgrade step"), security: () => changes("Do not log the key") })));
    expect(result).toMatchObject({ action: "owner_changes_requested", reasons: ["Architect: Add the upgrade step", "Security: Do not log the key"] });
    expect(startAgent).toHaveBeenCalledTimes(1);
    const run = deliveryRunsFor(session.id)[0];
    expect(listThread(run.id).filter((message) => message.kind === "handback")).toHaveLength(1);
    expect(statuses(session.id)).toMatchObject({ develop: "running", checks: "waiting", acceptance: "waiting" });

    finishTurn(session.id, "Fixed both.");
    const seen: ClaudeOneShotInput[] = [];
    expect(await evaluateFinishedSession(session.id, deps(ownerVerdicts({ architect: approve, security: approve }, seen)))).toMatchObject({ action: "accepted" });
    // The reviewers see what was asked before and the developer's answer.
    for (const input of seen.slice(0, 2)) {
      expect(input.prompt).toContain("Do not log the key");
      expect(input.prompt).toContain("Fixed both.");
    }
    expect(deliveryRunsFor(session.id)).toHaveLength(1);
  });

  it("waits at the plan approval and follows the answer", async () => {
    setPolicy("guided");
    const result = await launchBatch(PROJECT, [task("Tidy lib/b.ts")], { planRunner: plan(), startAgent: startAgent as never });
    expect(result).toMatchObject({ plan: "asked" });
    const sessionId = (result as { sessionId: string }).sessionId;
    expect(deliveryRunsFor(sessionId)[0]).toMatchObject({ status: "waiting" });
    const [decision] = listAttentionItems({ status: "open" });
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "reject" });
    const { tickWorkflows } = await import("@/lib/workflows/controller");
    await tickWorkflows({}, PROJECT);
    expect(deliveryRunsFor(sessionId)[0].status).toBe("failed");
  });

  it("does not pay for a finished review again when the same turn is evaluated after an interruption", async () => {
    installOwners();
    const session = executingSession();
    const seen: ClaudeOneShotInput[] = [];
    await evaluateFinishedSession(session.id, deps(ownerVerdicts({ architect: approve, security: approve }, seen), ["lib/mock-db.ts"]));
    const reviews = seen.length;
    // As if the process stopped between the reviews and the acceptance.
    transitionSessionStatus(session.id, "executing");
    updateRun(deliveryRunsFor(session.id)[0].id, (run) => {
      run.status = "running";
      run.states.acceptance = { status: "running", attempts: 1, rounds: 0 };
    });
    expect(await evaluateFinishedSession(session.id, deps(ownerVerdicts({ architect: approve }, seen), ["lib/mock-db.ts"]))).toMatchObject({ action: "accepted" });
    expect(seen).toHaveLength(reviews);
  });

  it("keeps every review when the workflow is switched off", async () => {
    installOwners();
    const saved = saveDefinition({ ...getDefinition(PROJECT, "change-delivery")!, enabled: false }, "test", "off");
    expect(saved.ok).toBe(true);
    expect(deliveryDefinition(PROJECT).steps.map((step) => step.id)).toContain("security_review");
    const session = executingSession();
    const seen: ClaudeOneShotInput[] = [];
    await evaluateFinishedSession(session.id, deps(ownerVerdicts({ architect: approve, security: approve }, seen)));
    expect(seen).toHaveLength(2);
  });

  it("attaches work in progress once, at the developer step", () => {
    const session = executingSession({ idle: false });
    expect(attachInFlightSessions()).toBeGreaterThan(0);
    expect(statuses(session.id)).toMatchObject({ plan: "skipped", approval: "skipped", develop: "running", checks: "waiting" });
    expect(attachInFlightSessions()).toBe(0);
    expect(deliveryRunsFor(session.id)).toHaveLength(1);
  });
});
