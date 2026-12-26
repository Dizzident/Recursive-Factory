import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { buildSessionBrief, launchBatch, replanAfterOwnerReview } from "@/lib/autonomy/dispatcher";
import { clearFailures } from "@/lib/autonomy/guards";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { createImprovementTaskFromPlaybook, getImprovementTask, installOwnerTemplatesForProject, listImprovementTasks, listPlaybooks } from "@/lib/mock-db";
import { everyReason } from "@/lib/playbooks/owner-review";
import { parseConsultAnswer, parseVerdict } from "@/lib/playbooks/owner-run";
import { truncateAtSentence } from "@/lib/playbooks/text";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { advanceRun, startRun } from "@/lib/workflows/engine";
import { listThread, postMessage } from "@/lib/workflows/thread";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";
import { approve, customDefinition, installOwners, ownerVerdicts, reviewLoopSteps } from "./workflows-helpers";

const MARKER = /…\[truncated: (\d+) more characters omitted\]$/;

/** Well over the old 600-character limit, with a recognisable ending. */
const LONG_REASON = `${"Keep the per-project users and do not widen the sandbox. ".repeat(20)}End the new rule with THE-LAST-WORDS.`;
const HUGE_REASON = "Explain why the helper is needed before adding it. ".repeat(80).trim();

const verdict = (extra: Record<string, unknown>) => JSON.stringify({ decision: "request_changes", summary: "Too broad.", ...extra });

describe("truncateAtSentence", () => {
  it("leaves short text unchanged", () => {
    expect(truncateAtSentence("Short note.", 100)).toBe("Short note.");
    expect(truncateAtSentence("x".repeat(100), 100)).toBe("x".repeat(100));
  });

  it("cuts at the last sentence end within the limit and says how much is missing", () => {
    const text = "First sentence is here. Second sentence is here. Third sentence is much longer than the room left.";
    const cut = truncateAtSentence(text, 60);
    expect(cut.replace(MARKER, "").trimEnd()).toBe("First sentence is here. Second sentence is here.");
    expect(Number(MARKER.exec(cut)![1])).toBe(text.length - "First sentence is here. Second sentence is here.".length);
  });

  it("falls back to a word boundary when there is no sentence end", () => {
    const cut = truncateAtSentence("alpha bravo charlie delta echo foxtrot", 22);
    expect(cut.replace(MARKER, "").trimEnd()).toBe("alpha bravo charlie");
    expect(cut).toMatch(MARKER);
  });

  it("does not throw away most of the text for an early sentence end", () => {
    const cut = truncateAtSentence(`No. ${"word ".repeat(40)}`, 100);
    expect(cut.replace(MARKER, "").length).toBeGreaterThan(80);
  });

  it("never splits the redaction marker", () => {
    for (let limit = 6; limit < 20; limit += 1) {
      const cut = truncateAtSentence("token=[REDACTED]and-more-text-without-a-space", limit).replace(MARKER, "").trimEnd();
      expect(cut === "token=" || cut.startsWith("token=[REDACTED]")).toBe(true);
    }
  });
});

describe("owner verdicts and thread notes", () => {
  it("passes a reason over 600 characters whole", () => {
    const parsed = parseVerdict(verdict({ reasons: [LONG_REASON] }));
    expect(parsed).toMatchObject({ decision: "request_changes", reasons: [LONG_REASON] });
  });

  it("marks a reason that is over the limit and ends it at a sentence", () => {
    const parsed = parseVerdict(verdict({ reasons: [HUGE_REASON] }));
    const [reason] = (parsed as { reasons: string[] }).reasons;
    expect(reason).toMatch(MARKER);
    expect(reason.replace(MARKER, "").trimEnd().endsWith("adding it.")).toBe(true);
    expect(reason.length).toBeLessThan(2100);
  });

  it("marks a long summary, recommendation, hard-stop reason and consult answer", () => {
    const parsed = parseVerdict(
      JSON.stringify({ decision: "escalate", summary: HUGE_REASON, recommendation: HUGE_REASON, hardStops: [{ category: "credentials", finding: "acts", reason: HUGE_REASON }] })
    ) as { summary: string; recommendation: string; hardStops: Array<{ reason: string }> };
    for (const text of [parsed.summary, parsed.recommendation, parsed.hardStops[0].reason]) expect(text).toMatch(MARKER);
    const consult = parseConsultAnswer(JSON.stringify({ answer: HUGE_REASON.repeat(3), sources: [], confidence: "high" }), { ownedPaths: [] });
    expect(consult.answer?.answer).toMatch(MARKER);
  });

  it("does not let the truncation marker pass for a hard-stop reason", () => {
    const reason = `${"\u200b".repeat(700)} words past the cut. ${"More words. ".repeat(20)}`;
    const parsed = parseVerdict(
      JSON.stringify({ decision: "approve", summary: "Fine.", hardStops: [{ category: "credentials", finding: "mentions_only", reason }] })
    ) as { hardStops: Array<{ finding: string; reason: string }> };
    expect(parsed.hardStops).toEqual([{ category: "credentials", finding: "acts", reason: "The owner gave no usable finding or reason." }]);
  });

  it("redacts a secret that sits across the cut, without splitting the marker", () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    for (let padding = 1960; padding <= 2000; padding += 5) {
      const parsed = parseVerdict(verdict({ reasons: [`${"x".repeat(padding)} ${secret} and then more words follow here.`] }));
      const [reason] = (parsed as { reasons: string[] }).reasons;
      expect(reason).not.toContain("ghp_");
      expect(reason.replace(/\[REDACTED\]/g, "")).not.toMatch(/\[RE/);
    }
  });

  it("keeps a long owner reason whole on the run thread and marks a longer one", () => {
    const run = { id: "wr-truncation", projectId: PROJECT };
    postMessage(run, { stepId: "plan", role: "Architect", kind: "step", summary: "s", reasons: [`Architect: ${LONG_REASON}`, HUGE_REASON.repeat(2)] });
    const [kept, cut] = listThread(run.id)[0].reasons!;
    expect(kept).toBe(`Architect: ${LONG_REASON}`);
    expect(cut).toMatch(MARKER);
  });
});

describe("no silent cut of review comments", () => {
  const LONG = "This comment is long and every word of it matters. ".repeat(100).trim();

  it("says how many reasons beyond the limit were left out", () => {
    const reasons = Array.from({ length: 15 }, (_, index) => `Change ${index + 1}.`);
    const parsed = parseVerdict(verdict({ reasons })) as { reasons: string[]; moreReasons: string[] };
    expect(parsed.reasons).toEqual([...reasons.slice(0, 12), "…[3 more reasons omitted]"]);
    // A person is shown the rest too.
    expect(parsed.moreReasons).toEqual(reasons.slice(12));
    expect(everyReason(parsed)).toEqual(reasons);
    expect(parseVerdict(verdict({ reasons: reasons.slice(0, 12) }))).not.toHaveProperty("moreReasons");
  });

  it("marks a long summary and reasons beyond 30 on the run thread", () => {
    const run = { id: "wr-cuts", projectId: PROJECT };
    postMessage(run, { stepId: "s", role: "Architect", kind: "step", summary: LONG, reasons: Array.from({ length: 33 }, (_, index) => `Reason ${index + 1}.`) });
    const [message] = listThread(run.id);
    expect(message.summary).toMatch(MARKER);
    expect(message.reasons).toHaveLength(31);
    expect(message.reasons![30]).toBe("…[3 more reasons omitted]");
  });

  it("marks a long audit entry, and redacts it before the cut", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const entry = recordAutopilotEvent({ projectId: PROJECT, ruleId: "owner_review", kind: "automatic", summary: LONG, outcome: `${"x".repeat(480)} ${token} ${LONG}` });
    expect(entry.summary).toMatch(MARKER);
    expect(entry.outcome).toMatch(MARKER);
    expect(entry.outcome).not.toContain("ghp_");
  });

  it("marks a step's detail that is cut", async () => {
    installOwners();
    const run = startRun({ definition: customDefinition(reviewLoopSteps(2)), trigger: { kind: "manual", key: "cuts" }, title: "Cuts" }).run;
    const done = (await advanceRun(run.id, { deps: { owner: { oneShot: ownerVerdicts({ architect: () => approve(LONG), security: () => approve() }) } } }))!;
    expect(done.states.architect.detail).toMatch(MARKER);
  });

  it("hands twelve long reasons back to the session whole", async () => {
    clearBusyProject();
    installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
    for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
    const reasons = Array.from({ length: 12 }, (_, index) => `${index + 1}. ${"Keep this rule as the document states it. ".repeat(40)}END-${index + 1}.`);
    const startAgent = vi.fn(async (_input: { message: string }) => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
    const result = await evaluateFinishedSession(executingSession().id, {
      runner: fakeRunner().runner,
      hasScript: () => true,
      startAgent: startAgent as never,
      owner: { change: async () => ({ files: ["Dockerfile"], diffs: {} }), oneShot: async () => ({ ok: true, text: verdict({ reasons }), costUsd: 0.01 }), repoRoot: "/nonexistent" }
    });
    expect(result.action).toBe("owner_changes_requested");
    for (const reason of reasons) expect(startAgent.mock.calls[0][0].message).toContain(reason);
  });
});

describe("owner notes reaching a plan", () => {
  const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
  const planRunner = (prompts: string[]) => async (input: ClaudeOneShotInput) => {
    prompts.push(input.prompt);
    return { ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Edit lib/project-user-runtime.ts sandbox"], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [] }) } as never;
  };
  const oneShot = async (input: ClaudeOneShotInput) => {
    const consult = (input.jsonSchema as { required?: string[] }).required?.includes("answer");
    const text = consult ? JSON.stringify({ answer: "Follow the documents.", sources: [], confidence: "high" }) : verdict({ reasons: [LONG_REASON] });
    return { ok: true as const, text, costUsd: 0.01 };
  };
  const queued = (runId: string) =>
    createImprovementTaskFromPlaybook({ projectId: PROJECT, runId, title: `Change lib/project-user-runtime.ts ${runId}`, detail: "d", recommendation: "Change the sandbox in lib/project-user-runtime.ts" })!;

  beforeEach(() => {
    clearBusyProject();
    clearQueuedTasks();
    installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
    for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
  });

  it("gives the revision and the next brief a long owner reason whole", async () => {
    setPolicy("balanced");
    const task = queued("t-long");
    const prompts: string[] = [];
    await launchBatch(PROJECT, [task], { planRunner: planRunner(prompts), startAgent, owner: { oneShot } });
    expect(prompts[1]).toContain(LONG_REASON);
    expect(buildSessionBrief([getImprovementTask(task.id)!])).toContain(LONG_REASON);
  });

  it("reports notes beyond the count limit instead of dropping them silently", async () => {
    setPolicy("guided", { planApproval: "ask" });
    const task = queued("t-many");
    const result = await launchBatch(PROJECT, [task], { planRunner: planRunner([]), startAgent, owner: { oneShot } });
    const sessionId = (result as { sessionId: string }).sessionId;
    const notes = Array.from({ length: 40 }, (_, index) => `Architect: note ${index + 1}`);
    expect(replanAfterOwnerReview(sessionId, notes)).toBe(true);
    const stored = listImprovementTasks("queued").find((entry) => entry.id === task.id)!.ownerNotes!;
    expect(stored).toHaveLength(37);
    expect(stored.slice(0, 36)).toEqual(notes.slice(0, 36));
    expect(stored[36]).toContain("4 more owner notes omitted");
  });
});
