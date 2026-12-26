import { beforeEach, describe, expect, it, vi } from "vitest";

/** Makes the note of a timed-out check impossible to read or write. */
const broken = vi.hoisted(() => ({ read: false, write: false }));
vi.mock("@/lib/mock-db", async (importOriginal) => {
  const db = await importOriginal<typeof import("@/lib/mock-db")>();
  const failIf = (failing: boolean, key: string) => {
    if (failing && key.startsWith("check_timeout:")) throw new Error("the database is gone");
  };
  return {
    ...db,
    readMetadataValue: (key: string) => (failIf(broken.read, key), db.readMetadataValue(key)),
    writeMetadataValue: (key: string, value: string) => (failIf(broken.write, key), db.writeMetadataValue(key, value))
  };
});

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { checkFinishedTurn, evaluateFinishedSession, inspectCheckout } from "@/lib/autonomy/finished-work";
import type { FinishedWorkDeps } from "@/lib/autonomy/finished-work";
import { failureCount } from "@/lib/autonomy/guards";
import { describeProfileItem, judgeChangedFiles } from "@/lib/developer-profile";
import { checkTimeoutKey, deleteProjectWithOptions, getProjectById, getSessionById, readMetadataValue, recordAgentTurn, writeMetadataValue } from "@/lib/mock-db";
import { readTestRuns } from "@/lib/playbooks/test-reruns";
import { deliveryRunsFor } from "@/lib/workflows/delivery";
import { listThread } from "@/lib/workflows/thread";
import { listAttentionItems } from "./autonomy-db";
import { PROJECT, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";
import type { CheckoutState } from "./autonomy-helpers";

const COMMIT = "a".repeat(40);
const restarted = () => vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
const messageOf = (startAgent: ReturnType<typeof restarted>) => (startAgent.mock.calls.at(-1) as unknown as [{ message: string }])[0].message;
const decisions = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");

/** A clock that moves 30 minutes between the two readings around each check, and a fixed host load. */
function deps(state: CheckoutState, startAgent = restarted()) {
  let time = 0;
  const { runner, calls } = fakeRunner(state);
  const all = {
    runner,
    hasScript: () => true,
    startAgent: startAgent as never,
    now: () => (time += 30 * 60_000),
    hostLoad: () => ({ load: [31.5, 20, 10.25], cpus: 16 })
  } satisfies FinishedWorkDeps;
  return { all, calls, startAgent };
}

const REPORT = "It ran 30.0 minutes; host load 31.50, 20.00, 10.25 (1, 5 and 15 minute averages) on 16 CPUs.";

describe("a finished-work check that times out", () => {
  it.each([
    ["the type check", { typecheckTimesOut: true }, "The type check timed out.", "npm run typecheck", 5],
    ["the tests", { testsTimeOut: true }, "The tests timed out.", "npm test", 30],
    ["the lint check", { lintTimesOut: true }, "The lint check timed out.", "npm run lint", 5]
  ] as const)("goes back to the agent as a timeout, after one run of %s", async (_name, state, problem, command, minutes) => {
    const session = executingSession();
    const { all, calls, startAgent } = deps(state);
    const result = await evaluateFinishedSession(session.id, all);
    expect(result).toMatchObject({ action: "unfinished_handed_back", reasons: [problem] });
    expect(messageOf(startAgent)).toContain(`${problem}\nTimed out after ${minutes} minutes. ${REPORT}`);
    expect(messageOf(startAgent)).not.toMatch(/failed|partial output/);
    expect(calls.filter((call) => call === command)).toHaveLength(1);
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("keeps the status failed, so nothing that reads it takes the check for passed", async () => {
    const inspection = await inspectCheckout(PROJECT, deps({ typecheckTimesOut: true, testsTimeOut: true, lintTimesOut: true }).all);
    expect(inspection).toMatchObject({ typecheck: "failed", tests: "failed", lint: "failed" });
  });

  it("names both a timeout and another check's real failure", async () => {
    const session = executingSession();
    const { all } = deps({ testsTimeOut: true, lint: 1 });
    const result = await evaluateFinishedSession(session.id, all);
    expect(result).toMatchObject({ action: "unfinished_handed_back", reasons: ["The tests timed out.", "The lint check failed."] });
  });

  it("tells a person it timed out, with the report, and warns that it keeps happening", async () => {
    setPolicy("guided", { escalation: { maxFailures: 1 } });
    // A leftover for a person: unfinished work is not sent back.
    const session = executingSession({ lastText: "Done. There are leftovers in tmp/." });
    const result = await evaluateFinishedSession(session.id, deps({ testsTimeOut: true }).all);
    expect(result.action).toBe("asked");
    const [decision] = decisions();
    expect(decision.severity).toBe("warning");
    expect(decision.detail).toContain("Tests: TIMED OUT");
    expect(decision.detail).toContain(`The tests timed out. Timed out after 30 minutes. ${REPORT}`);
    expect(decision.detail).toContain("The checks failed (timed out) 1 times in a row");
    expect(decision.detail).not.toMatch(/tests failed|FAILED|partial output/);
  });

  it("says it timed out in the reason when the app cannot accept the work", async () => {
    setPolicy("balanced", { escalation: { maxFailures: 1 } });
    // A leftover for a person: unfinished work is not sent back, so the gate's own reason is shown.
    const session = executingSession({ lastText: "Done. There are leftovers in tmp/." });
    const result = await evaluateFinishedSession(session.id, deps({ testsTimeOut: true }).all);
    expect(result.action).toBe("asked");
    expect(decisions()[0].detail).toContain("The app cannot accept this work on its own: the tests timed out.");
    expect(decisions()[0].detail).toContain("The checks failed (timed out) 1 times in a row for this work, so the app is not trying again by itself.");
  });

  it("says so in the workflow thread", async () => {
    setPolicy("guided");
    const session = executingSession();
    await evaluateFinishedSession(session.id, deps({ testsTimeOut: true }).all);
    const summaries = deliveryRunsFor(session.id).flatMap((run) => listThread(run.id)).map((message) => message.summary);
    expect(summaries.join("\n")).toContain("type check passed; tests timed out; lint passed.");
  });

  it("is recorded as a failed test run marked as a timeout, unlike a real failure", async () => {
    await inspectCheckout(PROJECT, deps({ head: COMMIT, testsTimeOut: true }).all);
    await inspectCheckout(PROJECT, deps({ head: COMMIT, tests: 1 }).all);
    const runs = readTestRuns(PROJECT);
    expect(runs).toMatchObject([{ commit: COMMIT, result: "failed", timedOut: true }, { commit: COMMIT, result: "failed" }]);
    expect(runs[1]).not.toHaveProperty("timedOut");
  });

  it("is not marked on the test record when another check timed out", async () => {
    await inspectCheckout(PROJECT, deps({ head: COMMIT, lintTimesOut: true }).all);
    expect(readTestRuns(PROJECT)).toMatchObject([{ result: "passed" }]);
    expect(readTestRuns(PROJECT)[0]).not.toHaveProperty("timedOut");
  });
});

describe("the note that a turn's check timed out", () => {
  const turnOf = (id: string) => getSessionById(id)!.agentTurn!.endedAt!;

  it("asks a person when the same turn is checked again and passes", async () => {
    const session = executingSession();
    // The first check, cut off before it could conclude (a restart).
    await inspectCheckout(PROJECT, deps({ testsTimeOut: true }).all, session.id, turnOf(session.id));
    const { all, startAgent } = deps({});
    const result = await evaluateFinishedSession(session.id, all);
    expect(result.action).toBe("asked");
    expect(getSessionById(session.id)?.status).toBe("executing");
    expect(startAgent).not.toHaveBeenCalled();
    expect(decisions()[0].detail).toContain("An earlier check of this turn timed out");
  });

  it("is written before the later checks run, so it survives one of them throwing", async () => {
    const session = executingSession();
    await expect(inspectCheckout(PROJECT, deps({ testsTimeOut: true, throwOn: "npm run lint" }).all, session.id, turnOf(session.id))).rejects.toThrow("boom");
    expect(readMetadataValue(checkTimeoutKey(session.id))).toBe(turnOf(session.id));
  });

  it("does not hold back a later turn that passes", async () => {
    const session = executingSession();
    await evaluateFinishedSession(session.id, deps({ testsTimeOut: true }).all);
    recordAgentTurn(session.id, { state: "idle", subtype: "success", endedAt: new Date(Date.now() + 5000).toISOString(), lastText: "Done." });
    expect((await evaluateFinishedSession(session.id, deps({}).all)).action).toBe("accepted");
  });

  it("asks a person when it cannot be written", async () => {
    broken.write = true;
    const session = executingSession();
    const { all, startAgent } = deps({ testsTimeOut: true });
    expect((await evaluateFinishedSession(session.id, all)).action).toBe("asked");
    expect(startAgent).not.toHaveBeenCalled();
    expect(decisions()[0].detail).toContain("could not inspect");
  });

  it("accepts nothing when it cannot be read", async () => {
    broken.read = true;
    const session = executingSession();
    await evaluateFinishedSession(session.id, deps({}).all).catch(() => undefined);
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("is deleted with its project", async () => {
    const session = executingSession();
    writeMetadataValue(checkTimeoutKey(session.id), turnOf(session.id));
    const name = getProjectById(PROJECT)!.name;
    expect((await deleteProjectWithOptions({ projectId: PROJECT, actorUserId: "u-admin", projectNameConfirmation: name, deleteRepositories: false })).ok).toBe(true);
    expect(readMetadataValue(checkTimeoutKey(session.id))).toBeFalsy();
  });
});

beforeEach(() => {
  broken.read = false;
  broken.write = false;
  setPolicy("balanced");
});

describe("a timed-out check whose agent cannot be restarted", () => {
  it("asks a person with the timeout report", async () => {
    const session = executingSession();
    const startAgent = vi.fn(async () => ({ ok: false as const, reason: "no host" }));
    const result = await evaluateFinishedSession(session.id, { ...deps({ testsTimeOut: true }).all, startAgent: startAgent as never });
    expect(result.action).toBe("asked");
    expect(decisions()[0].detail).toContain("Tests: TIMED OUT");
    expect(decisions()[0].detail).toContain(REPORT);
  });
});

describe("the count of repeated check failures", () => {
  const check = (id: string, state: CheckoutState) => checkFinishedTurn(id, { id: getSessionById(id)!.agentTurn!.id, endedAt: getSessionById(id)!.agentTurn!.endedAt!, lastText: "Done." }, deps(state).all);

  it.each([
    ["type check", { typecheckTimesOut: true }],
    ["tests", { testsTimeOut: true }],
    ["lint check", { lintTimesOut: true }]
  ])("includes a timeout of the %s, which does not clear it", async (_name, state) => {
    const session = executingSession();
    await check(session.id, { tests: 1 });
    await check(session.id, state);
    expect(failureCount("checks", session.id)).toBe(2);
    await check(session.id, {});
    expect(failureCount("checks", session.id)).toBe(0);
  });

  it("is still told where a check really failed beside one that timed out", async () => {
    setPolicy("balanced", { escalation: { maxFailures: 1 } });
    const session = executingSession({ lastText: "Done. There are leftovers in tmp/." });
    await evaluateFinishedSession(session.id, deps({ testsTimeOut: true, lint: 1 }).all);
    expect(decisions()[0].detail).toContain("The checks have failed 1 times in a row");
    expect(decisions()[0].detail).not.toContain("failed (timed out)");
  });
});

describe("the developer profile and a timed-out check", () => {
  const rule = (mode: "enforce" | "report") => ({ mode, check: "test" as const, text: "Tests pass" });
  const content = { unmatched: "note" as const, languages: [{ name: "TypeScript", patterns: ["*.ts"], rules: [rule("report"), rule("enforce")] }] };

  it("still calls both rules not met, and adds that the check timed out", () => {
    const items = judgeChangedFiles(content, ["a.ts"], { tests: "failed", timedOut: ["tests"] });
    expect(items.map(describeProfileItem)).toEqual([
      "[Report] Not met (the check timed out): Language 1, rule 1 (check: Tests)",
      "[Enforce] Not met (the check timed out): Language 1, rule 2 (check: Tests)"
    ]);
  });

  it("adds nothing for a check that really failed", () => {
    const items = judgeChangedFiles(content, ["a.ts"], { tests: "failed" });
    expect(items.map(describeProfileItem).join()).not.toContain("timed out");
  });
});
