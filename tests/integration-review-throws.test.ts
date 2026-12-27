/**
 * A review of a merge that throws, with real git (decision 0066, "One place for a held merge"): the merge is held for the
 * owners with a reason of its own, never combined, and a person's yes to what the question showed does not answer a later
 * review that could not run. Faked: every Claude run and the review itself, which throws when asked to.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const startAgent = vi.hoisted(() => vi.fn(async (input: { sessionId: string; message?: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false })));
const review = vi.hoisted(() => ({ throws: false }));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: startAgent }));
vi.mock("@/lib/integration-review", async (original) => {
  const actual = await original<typeof import("@/lib/integration-review")>();
  return {
    ...actual,
    reviewMergedChange: vi.fn(async (...args: Parameters<typeof actual.reviewMergedChange>) => {
      if (review.throws) throw new Error("the review broke");
      return actual.reviewMergedChange(...args);
    })
  };
});

import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { runIntegration } from "@/lib/integration";
import { getSessionById, setProjectMaxParallelSessions } from "@/lib/mock-db";
import { holdReasonKind } from "@/lib/must-ask/hold-reasons";
import { setGitHubMainForTests } from "@/lib/must-ask/main-door";
import { PROJECT } from "./autonomy-helpers";
import { fakeOwners } from "./gate-conformance/owners";
import { finishedSession, freshProject, githubMainIsMainTip, handOver, integrationTip, moveIntegration, repository, runner } from "./gate-conformance/repository";

beforeEach(() => {
  review.throws = false;
  githubMainIsMainTip();
  startAgent.mockClear();
  freshProject();
  setProjectMaxParallelSessions(PROJECT, 4);
  repository({ "lib/auth/session.ts": "export const sessionHours = 1;\n" });
});
afterEach(() => {
  setGitHubMainForTests(undefined);
  vi.unstubAllEnvs();
});

describe("a review of a merge that throws", () => {
  it("holds the merge for the owners with a reason of its own, and combines nothing", async () => {
    const work = finishedSession({ files: { "lib/auth/session.ts": "export const sessionHours = 4;\n" } });
    await evaluateFinishedSession(work.id, { runner: runner(), owner: { oneShot: fakeOwners().oneShot, gitMode: "real" }, startAgent: startAgent as never, gitMode: "real" });
    expect(getSessionById(work.id)!.status).toBe("completed");
    moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
    handOver();
    const before = integrationTip();
    review.throws = true;
    await runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: fakeOwners().oneShot }, startAgent: startAgent as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
    const state = getSessionById(work.id)!.integrationState!;
    expect(state.status).toBe("awaiting_review");
    expect(integrationTip()).toBe(before);
    expect(state.mustAskHeld!.effects.map((effect) => holdReasonKind(effect))).toEqual(["not_reviewed"]);
    expect(state.mustAskHeld!.owners).toMatchObject({ verdict: "not_run" });
  });
});
