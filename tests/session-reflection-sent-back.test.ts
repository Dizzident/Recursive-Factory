/** Which completed sessions are not reflected on because their work was never sent back (it-1006). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const oneShot = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: oneShot.run
}));

import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import * as backgroundJobs from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { recoverPendingReflections, runSessionReflection } from "@/lib/claude/session-reflection";
import * as store from "@/lib/mock-db";
import type { IntegrationState } from "@/lib/types";
import { deliveryRunsFor, ensureDeliveryRun } from "@/lib/workflows/delivery";
import { getDefinition, saveDefinition, updateRun } from "@/lib/workflows/store";
import { listThread, postMessage } from "@/lib/workflows/thread";
import { JUDGED, PROJECT, clearBusyProject, executingSession, fakeRunner, setPolicy, shownDiffs } from "./autonomy-helpers";
import { approve, changes, installOwners, ownerVerdicts } from "./workflows-helpers";

const REASON = "When this session was completed, nothing had sent its work back, so it was not reflected on.";
const ANSWER = { ok: true as const, text: JSON.stringify({ wentWell: ["Fine"], didNotGoWell: [], improvements: [] }) };
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
const deps = (more: object = {}) => ({ runner: fakeRunner().runner, hasScript: () => true, startAgent: startAgent as never, ...more });

let clock = 0;
/** The agent finished another turn, later than every one before it. */
const finishTurn = (sessionId: string, subtype = "success") => {
  clock += 1000;
  store.recordAgentTurn(sessionId, { state: "idle", endedAt: new Date(Date.now() + clock).toISOString(), subtype, lastText: "All done." });
};

/** Enough recorded work that the rule for short sessions cannot be what skips it. */
const withSpend = (sessionId: string) => store.recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 5, refId: sessionId });

/** A session with one developer turn that was evaluated; a person was asked, so it is still open. */
async function oneTurn(): Promise<string> {
  setPolicy("guided");
  const { id } = executingSession();
  withSpend(id);
  expect((await evaluateFinishedSession(id, deps())).action).toBe("asked");
  return id;
}

const decisionOf = (sessionId: string) =>
  store.listAttentionItems().find(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === sessionId)!;
const keepGoing = (sessionId: string) =>
  store.answerDecisionItem(decisionOf(sessionId).id, { optionId: "keep_going", text: "More", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
const integration = (patch: Partial<IntegrationState>): IntegrationState => ({ status: "queued", attempts: 0, queuedAt: "2026-12-26T00:00:00.000Z", updatedAt: "2026-12-26T00:00:00.000Z", ...patch });
const handBack = (sessionId: string, stepId: string) =>
  postMessage(deliveryRunsFor(sessionId)[0], { stepId, role: stepId, kind: "handback", verdict: "request_changes", summary: "Sent back.", reasons: ["Fix it"] });
const developerTurns = (sessionId: string) =>
  deliveryRunsFor(sessionId).map((run) => listThread(run.id).filter((message) => message.role === `developer (${sessionId})`).length);
const handBacks = (sessionId: string) => deliveryRunsFor(sessionId).flatMap((run) => listThread(run.id).filter((message) => message.kind === "handback"));

/** Reflects with a fake Claude; true when it was called. */
async function reflects(sessionId: string): Promise<boolean> {
  const runner = vi.fn(async (_input: ClaudeOneShotInput) => ANSWER);
  await runSessionReflection(sessionId, runner);
  const session = store.getSessionById(sessionId)!;
  expect(session.reflectionStatus).toBe(runner.mock.calls.length ? "completed" : "skipped");
  if (!runner.mock.calls.length) {
    expect(session.reflectionError).toBe(REASON);
    expect(session.reflectionRuns).toBeUndefined();
  }
  return runner.mock.calls.length > 0;
}

async function completeAndReflect(sessionId: string): Promise<boolean> {
  store.transitionSessionStatus(sessionId, "completed");
  return reflects(sessionId);
}

beforeEach(() => {
  clock = 0;
  clearBusyProject();
  startAgent.mockClear();
  oneShot.run.mockReset().mockResolvedValue(ANSWER);
  // The rule for a large backlog cannot be what skips a session here.
  vi.stubEnv("RF_REFLECTION_BACKLOG_LIMIT", "1000000");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("a completed session that was never sent back", () => {
  it("is skipped with the reason and starts no run when its work is accepted", async () => {
    const { id } = executingSession();
    withSpend(id);
    expect((await evaluateFinishedSession(id, deps())).action).toBe("accepted");
    await backgroundJobs.waitForBackgroundJobsForTests();

    expect(store.getSessionById(id)).toMatchObject({ status: "completed", reflectionStatus: "skipped", reflectionError: REASON });
    expect(store.getSessionById(id)!.reflectionRuns).toBeUndefined();
    expect(oneShot.run).not.toHaveBeenCalled();
  });

  it("is skipped after a person accepted its one turn", async () => {
    const id = await oneTurn();
    store.answerDecisionItem(decisionOf(id).id, { optionId: "accept", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    store.patchSession(id, { integrationState: integration({}) });
    expect(await completeAndReflect(id)).toBe(false);
  });

  it("is skipped when an earlier turn broke off before it was evaluated (a limit decision 0013 states)", async () => {
    setPolicy("guided");
    const { id } = executingSession({ idle: false });
    withSpend(id);
    finishTurn(id, "error_during_execution");
    expect((await evaluateFinishedSession(id, deps())).action).toBe("skipped");
    finishTurn(id);
    expect((await evaluateFinishedSession(id, deps())).action).toBe("asked");
    expect(await completeAndReflect(id)).toBe(false);
  });

  it("compares the turn with the newest delivery run", async () => {
    setPolicy("guided");
    const { id } = executingSession();
    withSpend(id);
    const older = ensureDeliveryRun(store.getSessionById(id)!);
    updateRun(older.id, (run) => {
      run.status = "cancelled";
      run.createdAt = "2026-01-01T00:00:00.000Z";
    });
    await evaluateFinishedSession(id, deps());
    expect(developerTurns(id)).toEqual([1, 0]);
    expect(await completeAndReflect(id)).toBe(false);
  });

  it("is not taken for sent back because of another session's records", async () => {
    const id = await oneTurn();
    const other = await oneTurn();
    handBack(other, "acceptance");
    keepGoing(other);
    finishTurn(other);
    await evaluateFinishedSession(other, deps());
    store.patchSession(other, { integrationState: integration({ attempts: 2 }) });
    expect(await completeAndReflect(id)).toBe(false);
    expect(await completeAndReflect(other)).toBe(true);
  });
});

describe("a completed session with one developer turn that was sent back", () => {
  it.each<[string, (sessionId: string) => unknown]>([
    ["an integration attempt", (id) => store.patchSession(id, { integrationState: integration({ attempts: 1 }) })],
    ["a person's integration retry, which set the count back to 0", (id) => store.patchSession(id, { integrationState: integration({ retried: true }) })],
    ["an integration record without a count", (id) => store.patchSession(id, { integrationState: { ...integration({}), attempts: undefined as never } })],
    ["an acceptance hand-back", (id) => handBack(id, "acceptance")],
    ["an owner review's hand-back", (id) => handBack(id, "security_review")],
    ["a keep-going answer", (id) => keepGoing(id)]
  ])("is reflected on after %s", async (_name, send) => {
    const id = await oneTurn();
    expect(send(id)).toBeTruthy();
    expect(developerTurns(id)).toEqual([1]);
    expect(await completeAndReflect(id)).toBe(true);
  });
});

describe("a completed session whose records do not show exactly one evaluated turn", () => {
  it("is reflected on after a correction a person typed in the chat", async () => {
    const id = await oneTurn();
    store.recordAgentTurn(id, { state: "working" });
    finishTurn(id);
    setPolicy("balanced");
    expect((await evaluateFinishedSession(id, deps())).action).toBe("accepted");
    await backgroundJobs.waitForBackgroundJobsForTests();

    expect(handBacks(id)).toEqual([]);
    expect(developerTurns(id)).toEqual([2]);
    // Also shows that the fake replaces the real call on this path.
    expect(oneShot.run).toHaveBeenCalledTimes(1);
    expect(store.getSessionById(id)!.reflectionStatus).toBe("completed");
  });

  it("is reflected on after a send-back in a workflow whose acceptance has no loop, with one turn in each of two runs", async () => {
    installOwners();
    const current = getDefinition(PROJECT, "change-delivery")!;
    const steps = current.steps.map((step) => (step.id === "acceptance" ? { ...step, loop: undefined } : step));
    expect(saveDefinition({ ...current, steps }, "test", "no loop").ok).toBe(true);
    const owner = (architect: typeof approve) => deps({ owner: { change: async () => ({ files: ["lib/mock-db.ts"], diffs: shownDiffs(["lib/mock-db.ts"]), judged: JUDGED }), oneShot: ownerVerdicts({ architect, security: approve, quality: approve }) as never, repoRoot: "/nonexistent" } });
    const { id } = executingSession();
    withSpend(id);
    expect((await evaluateFinishedSession(id, owner(() => changes("Add a test")))).action).toBe("owner_changes_requested");
    finishTurn(id);
    expect((await evaluateFinishedSession(id, owner(approve))).action).toBe("accepted");
    await backgroundJobs.waitForBackgroundJobsForTests();

    expect(handBacks(id)).toEqual([]);
    expect(developerTurns(id)).toEqual([1, 1]);
    expect(oneShot.run).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (sessionId: string) => void]>([
    ["failed", (id) => finishTurn(id, "error_during_execution")],
    ["is still running", (id) => void store.recordAgentTurn(id, { state: "working" })],
    ["is running again, with the last end still stored", (id) => void store.recordAgentTurn(id, { ...store.getSessionById(id)!.agentTurn!, state: "working" })],
    [
      "has no recorded end, like the checks",
      (id) => {
        store.recordAgentTurn(id, { state: "idle", subtype: "success" });
        updateRun(deliveryRunsFor(id)[0].id, (run) => void (run.states.checks.data = undefined));
      }
    ]
  ])("is reflected on when the latest turn %s", async (_name, change) => {
    const id = await oneTurn();
    change(id);
    expect(developerTurns(id)).toEqual([1]);
    expect(await completeAndReflect(id)).toBe(true);
  });

  it("is reflected on without a delivery run", async () => {
    const { id } = executingSession();
    withSpend(id);
    expect(deliveryRunsFor(id)).toEqual([]);
    expect(await completeAndReflect(id)).toBe(true);
  });

  it("is reflected on when the run was checked but recorded no developer turn", async () => {
    const { id } = executingSession();
    withSpend(id);
    const { endedAt } = store.getSessionById(id)!.agentTurn!;
    updateRun(ensureDeliveryRun(store.getSessionById(id)!).id, (run) => void (run.states.checks.data = { turn: endedAt }));
    expect(developerTurns(id)).toEqual([0]);
    expect(await completeAndReflect(id)).toBe(true);
  });

  it("is reflected on when its run was attached to work in progress", async () => {
    setPolicy("guided");
    const { id } = executingSession();
    withSpend(id);
    ensureDeliveryRun(store.getSessionById(id)!, "upgrade");
    await evaluateFinishedSession(id, deps());
    expect(developerTurns(id)).toEqual([1]);
    expect(await completeAndReflect(id)).toBe(true);
  });
});

describe("what the rule never skips", () => {
  it("reflects on a failed session", async () => {
    const id = await oneTurn();
    store.transitionSessionStatus(id, "failed", { errorSummary: "Broke" });
    expect(await reflects(id)).toBe(true);
  });

  it("reflects when a person asked for it", async () => {
    const id = await oneTurn();
    store.transitionSessionStatus(id, "completed");
    store.updateSessionReflectionStatus(id, "failed", "Not signed in");
    store.updateSessionReflectionStatus(id, "pending", undefined, { requestedByPerson: true });
    expect(await reflects(id)).toBe(true);
  });

  it.each(["listWorkflowRunsForSession", "listWorkflowMessages", "listAttentionItems"] as const)("reflects when %s cannot read the records", async (name) => {
    const id = await oneTurn();
    const read = vi.spyOn(store, name).mockImplementation(() => {
      throw new Error("unreadable");
    });
    expect(await completeAndReflect(id)).toBe(true);
    expect(read).toHaveBeenCalled();
  });
});

describe("a skipped session that is handed back later", () => {
  it("is reflected on exactly once when it is completed again", async () => {
    const id = await oneTurn();
    expect(await completeAndReflect(id)).toBe(false);
    store.patchSession(id, { integrationState: integration({ status: "conflict", attempts: 1 }) });
    store.transitionSessionStatus(id, "executing");
    store.transitionSessionStatus(id, "completed");

    const runner = vi.fn(async (_input: ClaudeOneShotInput) => ANSWER);
    await runSessionReflection(id, runner);
    store.transitionSessionStatus(id, "executing");
    store.transitionSessionStatus(id, "completed");
    await runSessionReflection(id, runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(store.getSessionById(id)!.reflectionStatus).toBe("completed");
  });

  it("waits without a job when the agent could not start, until a restart reflects on it once", async () => {
    const id = await oneTurn();
    expect(await completeAndReflect(id)).toBe(false);
    // The writes of `handBack` in lib/integration.ts when the agent cannot be started.
    store.patchSession(id, { integrationState: integration({ status: "conflict", attempts: 1 }) });
    store.transitionSessionStatus(id, "executing");
    store.transitionSessionStatus(id, "completed");
    await backgroundJobs.waitForBackgroundJobsForTests();
    expect(store.getSessionById(id)!.reflectionStatus).toBe("pending");
    expect(oneShot.run).not.toHaveBeenCalled();

    vi.spyOn(backgroundJobs, "processBootTimeIso").mockReturnValue("2999-01-01T00:00:00.000Z");
    for (let restart = 0; restart < 2; restart += 1) {
      recoverPendingReflections();
      await backgroundJobs.waitForBackgroundJobsForTests();
    }
    expect(oneShot.run.mock.calls.filter(([input]) => input.sessionId === id)).toHaveLength(1);
    expect(store.getSessionById(id)!.reflectionStatus).toBe("completed");
  });
});
