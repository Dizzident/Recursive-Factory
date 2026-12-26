/**
 * One owner asks for changes and another asks for a person, or could not review: the requests go back first, and a
 * person is still asked. Nothing that happens to the session in between loses the question (threat-model gap 77).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
const agentStart = vi.hoisted(() => vi.fn());
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: agentStart }));

import { carriedEscalations, carryEscalations } from "@/lib/autonomy/carried-escalations";
import { answerDecision } from "@/lib/autonomy/decisions";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { getDb } from "@/lib/db/connection";
import { getAttentionItem, getSessionById, listAttentionItems, patchSession, recordAgentTurn, setProjectMaxParallelSessions, transitionSessionStatus } from "@/lib/mock-db";
import { GATE_CODE_FILES } from "@/lib/autonomy/policy";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import { transitionSession } from "@/lib/session-lifecycle";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy, shownDiffs } from "./autonomy-helpers";
import { approve, changes, installOwners, ownerVerdicts } from "./workflows-helpers";
import type { Verdict } from "./workflows-helpers";

const ADMIN = { id: "u-admin", role: "admin" as const };
const started = { ok: true as const, runtimeSessionId: "r", alreadyRunning: false };
const refused = { ok: false as const, reason: "the host is away" };
const escalate = (summary = "ESCALATION-TEXT"): Verdict => ({ decision: "escalate", summary });
const request = () => changes("Use the helper.");

type Owners = { architect?: () => Verdict; security?: () => Verdict };
const BOTH: Owners = { architect: () => escalate(), security: request };
const APPROVED: Owners = { architect: approve, security: approve };

let turns = 0;
let commit = "a".repeat(40);

/** The agent ends one more turn, and the owners answer. Both owners take lib/mock-db.ts. */
async function round(sessionId: string, verdicts: Owners, options: { lastText?: string; files?: string[]; tests?: number; seen?: ClaudeOneShotInput[]; during?: () => Promise<unknown> } = {}) {
  turns += 1;
  recordAgentTurn(sessionId, { state: "idle", subtype: "success", endedAt: new Date(Date.UTC(2030, 0, 1, 0, 0, turns)).toISOString(), lastText: options.lastText ?? "Done." });
  const files = options.files ?? ["lib/mock-db.ts"];
  const change = async (): Promise<ChangeSet> => ({ files, diffs: shownDiffs(files), judged: { commit, tree: "c".repeat(40), from: "d".repeat(40) } });
  const verdict = ownerVerdicts(verdicts, options.seen);
  const oneShot = async (input: ClaudeOneShotInput) => (await options.during?.(), verdict(input));
  return evaluateFinishedSession(sessionId, {
    runner: fakeRunner({ commit, tests: options.tests }).runner,
    hasScript: () => true,
    startAgent: agentStart as never,
    owner: { change, oneShot: oneShot as never, repoRoot: "/nonexistent" }
  });
}

const asked = (result: Awaited<ReturnType<typeof round>>) => {
  if (result.action !== "asked") throw new Error(`expected a question, got ${result.action}`);
  return getAttentionItem(result.decisionId)!;
};
const questions = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");
const notices = (sessionId: string) => listAttentionItems({ status: "open" }).filter((item) => item.title.startsWith(`${sessionId} ended before`));
const sentMessage = (at: number) => (agentStart.mock.calls[at] as [{ message: string }])[0].message;

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  // Everything is accepted automatically where nothing else asks.
  setPolicy("autonomous");
  installOwners();
  agentStart.mockReset();
  agentStart.mockResolvedValue(started);
  commit = "a".repeat(40);
});

describe("a request together with a question for a person", () => {
  it("goes back with both and creates no question", async () => {
    const session = executingSession();
    expect(await round(session.id, BOTH)).toMatchObject({ action: "owner_changes_requested" });
    expect(sentMessage(0)).toContain("Security: Use the helper.");
    expect(sentMessage(0)).toContain("Architect asked for a person: ESCALATION-TEXT");
    expect(questions()).toEqual([]);
  });

  it.each([
    ["the owner escalates again", BOTH.architect!],
    ["the owner approves now", approve]
  ])("asks a person once nothing is requested any more, when %s", async (_case, architect) => {
    const session = executingSession();
    await round(session.id, BOTH);
    const seen: ClaudeOneShotInput[] = [];
    commit = "b".repeat(40);
    const item = asked(await round(session.id, { architect, security: approve }, { seen }));
    expect(item.detail).toContain("Architect asked for a person: ESCALATION-TEXT");
    expect(item.recommendation).toContain("No suggested answer");
    expect(getSessionById(session.id)?.status).toBe("executing");
    // The owners of the next round read it too.
    expect(seen[0].prompt).toContain("Architect asked for a person: ESCALATION-TEXT");
  });

  it("still asks after two send-backs, the second without an escalation", async () => {
    const session = executingSession();
    await round(session.id, BOTH);
    commit = "b".repeat(40);
    expect(await round(session.id, { architect: approve, security: request })).toMatchObject({ action: "owner_changes_requested" });
    expect(sentMessage(1)).toContain("ESCALATION-TEXT");
    commit = "e".repeat(40);
    expect(asked(await round(session.id, APPROVED)).detail).toContain("ESCALATION-TEXT");
  });

  it.each(["The retention period needs a human decision; I guessed 14 days.", "A person should delete the old export folder."])("asks at once when the agent asked for a person, even in the middle of its report: %s", async (words) => {
    const session = executingSession();
    const lastText = `Done.\n\n${words}\n\nAll checks pass.`;
    const item = asked(await round(session.id, BOTH, { lastText }));
    expect(agentStart).not.toHaveBeenCalled();
    expect(item.detail).toContain("ESCALATION-TEXT");
    expect(item.detail).toContain("Use the helper.");
  });

  it("asks about a protected file when the work comes back finished, with the owner's question", async () => {
    const session = executingSession();
    const files = ["lib/autonomy/policy.ts", "lib/mock-db.ts"];
    expect(await round(session.id, BOTH, { files })).toMatchObject({ action: "owner_changes_requested" });
    commit = "b".repeat(40);
    const item = asked(await round(session.id, APPROVED, { files }));
    expect(item.decision?.ruleId).toBe("hard_stop:policy_change");
    expect(item.detail).toContain("ESCALATION-TEXT");
  });

  it("does not suggest accepting it where the policy asks anyway", async () => {
    setPolicy("guided");
    const session = executingSession();
    await round(session.id, BOTH);
    commit = "b".repeat(40);
    const item = asked(await round(session.id, APPROVED));
    expect(item.detail).toContain("ESCALATION-TEXT");
    expect(item.recommendation).toContain("No suggested answer");
  });
});

describe("an owner that could not review", () => {
  const MISSING: Owners = { architect: undefined, security: request };

  it("is run again in the next round, and asks for nothing once it has reviewed", async () => {
    const session = executingSession();
    expect(await round(session.id, MISSING)).toMatchObject({ action: "owner_changes_requested" });
    expect(carriedEscalations(session.id)).toMatchObject([{ ownerName: "Architect", kind: "unavailable" }]);
    commit = "b".repeat(40);
    const seen: ClaudeOneShotInput[] = [];
    expect(await round(session.id, APPROVED, { seen })).toMatchObject({ action: "accepted" });
    expect(seen).toHaveLength(2);
    expect(getSessionById(session.id)?.carriedEscalations).toBeUndefined();
  });

  it("is asked about when it still cannot review", async () => {
    const session = executingSession();
    await round(session.id, MISSING);
    commit = "b".repeat(40);
    const item = asked(await round(session.id, { architect: undefined, security: approve }));
    expect(item.detail).toContain("Architect could not review it");
  });

  it("does not settle another owner's missing review, nor an escalation of its own", async () => {
    const session = executingSession();
    await round(session.id, BOTH);
    patchSession(session.id, { carriedEscalations: [...carriedEscalations(session.id), { id: "esc-x", ownerId: "gone", ownerName: "UX Designer", kind: "unavailable", text: "down", at: "" }] });
    commit = "b".repeat(40);
    asked(await round(session.id, APPROVED));
    expect(carriedEscalations(session.id).map((entry) => entry.ownerName)).toEqual(["Architect", "UX Designer"]);
  });
});

describe("what cannot lose the question", () => {
  it("is stored before the agent starts, so a restart keeps it", async () => {
    const session = executingSession();
    agentStart.mockImplementationOnce(async () => {
      // Read from the database itself, which is all a restarted app has.
      const row = getDb().prepare("SELECT json FROM records WHERE type = 'session' AND id = ?").get(session.id) as { json: string };
      expect(row.json).toContain("ESCALATION-TEXT");
      return started;
    });
    await round(session.id, BOTH);
    expect(agentStart).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the limit of rounds is reached", () => setPolicy("autonomous", { escalation: { maxFailures: 1 } })],
    ["the agent cannot be started", () => agentStart.mockResolvedValue(refused)]
  ])("is asked when %s", async (_case, prepare) => {
    const session = executingSession();
    prepare();
    await round(session.id, BOTH);
    commit = "b".repeat(40);
    const item = asked(await round(session.id, { architect: approve, security: request }));
    expect(item.detail).toContain("Architect asked for a person: ESCALATION-TEXT");
    expect(item.detail).toContain("Use the helper.");
  });

  it("is asked with work that stays unfinished", async () => {
    const session = executingSession();
    await round(session.id, BOTH);
    for (let i = 0; i < 3; i += 1) expect(await round(session.id, APPROVED, { tests: 1 })).toMatchObject({ action: "unfinished_handed_back" });
    expect(asked(await round(session.id, APPROVED, { tests: 1 })).detail).toContain("ESCALATION-TEXT");
  });

  it.each([["failed"], ["stopped"]] as const)("tells a person when the session is %s first, and asks if the work goes on", async (how) => {
    const session = executingSession();
    await round(session.id, BOTH);
    transitionSession(session.id, "failed", how === "stopped" ? { endReason: "stopped" } : { errorSummary: "boom" });
    expect(notices(session.id)).toMatchObject([{ detail: expect.stringContaining("Architect asked for a person: ESCALATION-TEXT") }]);
    transitionSessionStatus(session.id, "executing");
    commit = "b".repeat(40);
    expect(asked(await round(session.id, APPROVED)).detail).toContain("ESCALATION-TEXT");
  });

  it("is told to a person when the session is completed by hand and nothing is combined, and left to the merge otherwise", async () => {
    for (const parallel of [1, 2]) {
      setProjectMaxParallelSessions(PROJECT, parallel);
      const session = executingSession();
      patchSession(session.id, { branchName: `rf/session-${session.id}` });
      await round(session.id, BOTH);
      transitionSession(session.id, "completed", { actorUserId: "u-admin" });
      expect(notices(session.id)).toHaveLength(parallel === 1 ? 1 : 0);
      // The review of the merge holds the work while this is there (tests/integration-review.test.ts).
      expect(carriedEscalations(session.id)).toHaveLength(1);
      if (parallel === 2) expect(getSessionById(session.id)?.integrationState?.status).toBe("queued");
    }
  });
});

describe("a session that goes on while its finished work is checked", () => {
  /** `during` runs once, while the owners review. */
  const roundDuring = (sessionId: string, during: () => unknown, verdicts: Owners) => {
    let once: Promise<unknown> | undefined;
    return round(sessionId, verdicts, { during: () => (once ??= Promise.resolve(during())) });
  };

  it("accepts nothing after a person told the agent to keep going, although that settled the question", async () => {
    const session = executingSession();
    await round(session.id, BOTH);
    commit = "b".repeat(40);
    const item = asked(await round(session.id, APPROVED));
    let answered: Promise<unknown> | undefined;
    agentStart.mockImplementation(async () => (recordAgentTurn(session.id, { state: "working" }), started));
    const result = await roundDuring(session.id, () => (answered = answerDecision({ itemId: item.id, user: ADMIN, optionId: "keep_going", text: "Change the limit." })), APPROVED);
    expect(await answered).toMatchObject({ ok: true });
    expect(result).toMatchObject({ action: "skipped" });
    expect(getSessionById(session.id)).toMatchObject({ status: "executing", agentTurn: { state: "working" } });
    // The next turn is judged as usual.
    commit = "e".repeat(40);
    expect(await round(session.id, APPROVED)).toMatchObject({ action: "accepted" });
  });

  it("keeps what an owner left for a person when the turn it reviewed is no longer the last", async () => {
    const session = executingSession();
    const later = () => recordAgentTurn(session.id, { state: "idle", subtype: "success", endedAt: "2031-01-01T00:00:00.000Z", lastText: "More." });
    expect(await roundDuring(session.id, later, { architect: () => escalate(), security: approve })).toMatchObject({ action: "skipped" });
    expect(questions()).toEqual([]);
    commit = "b".repeat(40);
    turns += 100_000_000;
    expect(asked(await round(session.id, APPROVED)).detail).toContain("ESCALATION-TEXT");
  });

  it("tells a person when the work was completed at another commit and no merge asks again", async () => {
    setPolicy("guided");
    setProjectMaxParallelSessions(PROJECT, 1);
    const session = executingSession();
    const item = asked(await round(session.id, APPROVED));
    commit = "b".repeat(40);
    let answered: Promise<unknown> | undefined;
    await roundDuring(session.id, () => (answered = answerDecision({ itemId: item.id, user: ADMIN, optionId: "accept" })), { architect: () => escalate(), security: approve });
    expect(await answered).toMatchObject({ ok: true });
    expect(getSessionById(session.id)?.status).toBe("completed");
    expect(notices(session.id)).toMatchObject([{ detail: expect.stringContaining("ESCALATION-TEXT") }]);
  });
});

describe("only an answer to a question that showed it settles it", () => {
  async function waiting() {
    const session = executingSession();
    await round(session.id, BOTH);
    commit = "b".repeat(40);
    return { id: session.id, item: asked(await round(session.id, APPROVED)) };
  }

  it.each(["accept", "stop"])("is settled by the answer %s", async (optionId) => {
    const { id, item } = await waiting();
    expect(await answerDecision({ itemId: item.id, user: ADMIN, optionId })).toMatchObject({ ok: true });
    expect(getSessionById(id)).toMatchObject({ status: optionId === "accept" ? "completed" : "failed" });
    expect(carriedEscalations(id)).toEqual([]);
    expect(notices(id)).toEqual([]);
  });

  it("is settled by a note to the agent only when the agent got it", async () => {
    const { id, item } = await waiting();
    agentStart.mockResolvedValue(refused);
    await answerDecision({ itemId: item.id, user: ADMIN, optionId: "keep_going", text: "Keep it." });
    expect(carriedEscalations(id)).toHaveLength(1);
    const [again] = questions();
    agentStart.mockResolvedValue(started);
    await answerDecision({ itemId: again.id, user: ADMIN, optionId: "keep_going", text: "Keep it." });
    expect(carriedEscalations(id)).toEqual([]);
  });

  it("is not settled by an answer to an earlier question that did not show it", async () => {
    setPolicy("guided");
    const session = executingSession();
    const earlier = asked(await round(session.id, APPROVED));
    commit = "b".repeat(40);
    expect(await round(session.id, BOTH)).toMatchObject({ action: "owner_changes_requested" });
    await answerDecision({ itemId: earlier.id, user: ADMIN, optionId: "accept" });
    expect(getSessionById(session.id)?.status).toBe("completed");
    expect(carriedEscalations(session.id)).toHaveLength(1);
  });
});

describe("the stored entries", () => {
  it("keeps the same words of one owner once, and hides secrets", () => {
    const session = executingSession();
    const said = { ownerId: "o", ownerName: "Architect", decision: "escalate" as const, summary: "Is the key sk-ant-abcdefghijklmnopqrstuvwx still used?" };
    carryEscalations(session.id, [said, { ...said, decision: "approve", summary: "APPROVAL" }]);
    carryEscalations(session.id, [said]);
    const [entry, ...more] = carriedEscalations(session.id);
    expect(more).toEqual([]);
    expect(entry.text).toBe("Is the key [REDACTED] still used?");
  });

  it("are kept whole, however long", () => {
    const session = executingSession();
    const summary = `${"Security's own request, in full. ".repeat(600)}LAST-REQUEST`;
    carryEscalations(session.id, [{ ownerId: "o", ownerName: "Security", decision: "escalate", summary }]);
    expect(carriedEscalations(session.id)[0].text).toBe(summary);
  });

  it("are written by protected code", () => {
    expect(GATE_CODE_FILES).toEqual(expect.arrayContaining(["lib/autonomy/carried-escalations.ts", "lib/playbooks/review-reuse.ts"]));
  });
});
