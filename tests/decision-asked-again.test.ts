import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/background-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/background-runtime")>()),
  startAgentInBackground: vi.fn(async () => ({ ok: false, reason: "no agent in tests" }))
}));
// Every plan here comes from a fake runner; this keeps any other call away from a real `claude`.
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));

import { ANSWER_SETTLES_MS, isQuestionKey } from "@/lib/autonomy/decision-keys";
import { answerDecision, requestDecision, requestDecisionAgain } from "@/lib/autonomy/decisions";
import type { DecisionDraft } from "@/lib/autonomy/decisions";
import { runDecisionContinuation } from "@/lib/autonomy/continuations";
import { declineTasks, dispatchApprovedTasks, dispatchProject, holdTasksForBudget, waitForPlanningForTests } from "@/lib/autonomy/dispatcher";
import { clearFailures, failureCount, recordFailure } from "@/lib/autonomy/guards";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { shownAdvice } from "@/lib/autonomy/recommendation";
import { routeProposal } from "@/lib/autonomy/proposals";
import { recoverInterruptedSessions } from "@/lib/autonomy/recovery";
import { approvalOf, policyVersion, startIsApproved, textsOf } from "@/lib/autonomy/start-approval";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import { getDb } from "@/lib/db/connection";
import { pauseDispatch, resumeDispatch } from "@/lib/dispatch/pause";
import {
  answerDecisionItem,
  createImprovementTaskFromPlaybook,
  createPlaybookRun,
  getAttentionItem,
  getImprovementTask,
  getSessionById,
  inviteUser,
  listAttentionItems,
  patchImprovementTask,
  transitionSessionStatus,
  updateImprovementTaskStatus,
  withdrawDecisionItem
} from "@/lib/mock-db";
import { createProposalsFromReport } from "@/lib/playbooks/proposals";
import { sessionStepSentence } from "@/lib/session-step";
import type { AttentionItem, ImprovementTask } from "@/lib/types";
import { ensureDeliveryRun } from "@/lib/workflows/delivery";
import { advanceRun, cancelRun, startRun } from "@/lib/workflows/engine";
import type { StepContext } from "@/lib/workflows/engine";
import { ask } from "@/lib/workflows/steps/generic";
import { clarify, releaseOutcome } from "@/lib/workflows/steps/process";
import { getRun, updateRun } from "@/lib/workflows/store";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, setPolicy } from "./autonomy-helpers";
import { makePlaybook } from "./playbooks-helpers";
import { changes, customDefinition, installOwners, ownerVerdicts, reviewLoopSteps } from "./workflows-helpers";

const admin = { id: "u-admin", role: "admin" as const };
const LONG_AGO = () => new Date(Date.now() - ANSWER_SETTLES_MS - 60_000).toISOString();
const open = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.kind === "decision");
/** The answer is stored and nothing carries it out, as when the app stops in between. */
const answerOnly = (item: AttentionItem, optionId: string, answeredAt = LONG_AGO()) => answerDecisionItem(item.id, { optionId, answeredByUserId: "u-admin", answeredAt });

function task(title: string) {
  return createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${title}`, title, detail: title, recommendation: title })!;
}

const failing = () => vi.fn(async () => ({ ok: false as const, code: "claude_error" as const, reason: "The planner broke." }));
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs-1", alreadyRunning: false }));

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  vi.mocked(startAgentInBackground).mockClear();
});

describe("asking again under a key", () => {
  const draft = (): DecisionDraft => ({
    projectId: PROJECT,
    dedupeKey: "block:1",
    title: "t",
    question: "q",
    context: "c",
    options: [{ id: "approve", label: "Yes", description: "d" }],
    ruleId: "escalation",
    action: { type: "dispatch_tasks", taskIds: ["none"] }
  });

  it("reuses an open question, and asks a new one after each answered or withdrawn one", () => {
    const first = requestDecisionAgain(draft());
    expect(first.created).toBe(true);
    expect(requestDecisionAgain(draft())).toMatchObject({ created: false, item: { id: first.item.id } });
    answerOnly(first.item, "approve", new Date().toISOString());
    const second = requestDecisionAgain(draft());
    expect(second).toMatchObject({ created: true, item: { decision: { dedupeKey: "block:1:1" } } });
    expect(requestDecisionAgain(draft())).toMatchObject({ created: false, item: { id: second.item.id } });
    withdrawDecisionItem(second.item.id);
    expect(requestDecisionAgain(draft())).toMatchObject({ created: true, item: { decision: { dedupeKey: "block:1:2" } } });
    expect(open()).toHaveLength(1);
  });

  it("waits for a recent answer only where the caller says it may still be carried out", () => {
    const { item } = requestDecision(draft());
    answerOnly(item, "approve", new Date().toISOString());
    expect(requestDecisionAgain(draft(), { mayBeInProgress: true })).toMatchObject({ created: false, item: { id: item.id } });
    expect(requestDecisionAgain(draft()).created).toBe(true);
  });

  it("knows the keys of one question from those of another", () => {
    expect(["a:1", "a:1:2", "a:12", "a:1:x", "a"].map((key) => isQuestionKey(key, "a:1"))).toEqual([true, true, false, false, false]);
  });
});

describe("work that keeps failing", () => {
  const block = (id: string) => {
    patchImprovementTask(id, { dispatchAttempts: loadPolicy(PROJECT).rules.escalation.maxFailures, holdUntil: undefined });
  };

  it("is asked about after every new block, once each, however many passes look", async () => {
    const { id } = task("Tidy lib/a.ts");
    const deps = { planRunner: failing(), startAgent };
    const seen = new Set<string>();
    for (let round = 0; round < 3; round += 1) {
      block(id);
      for (let pass = 0; pass < 3; pass += 1) await dispatchProject(PROJECT, deps);
      expect(open()).toHaveLength(1);
      expect(getImprovementTask(id)!.dispatchState).toBe("blocked");
      seen.add(open()[0].id);
      expect(await answerDecision({ itemId: open()[0].id, user: admin, optionId: "approve" })).toMatchObject({ ok: true });
      await waitForPlanningForTests();
      expect(getImprovementTask(id)!.dispatchState).toBeUndefined();
      expect(open()).toHaveLength(0);
    }
    expect(seen.size).toBe(3);
    expect(deps.planRunner).not.toHaveBeenCalled();
  });

  it("goes back to the queue when it is approved while new work is paused", async () => {
    const { id } = task("Tidy lib/a.ts");
    recordFailure("task", id);
    block(id);
    await dispatchProject(PROJECT, { planRunner: failing(), startAgent });
    pauseDispatch(PROJECT, "u-admin");
    expect(await dispatchApprovedTasks([id], {}, { tryAgain: true })).toMatchObject({ status: "waiting", code: "paused" });
    expect(getImprovementTask(id)).toMatchObject({ status: "queued", dispatchAttempts: 0 });
    expect(getImprovementTask(id)!.dispatchState).toBeUndefined();
    expect(failureCount("task", id)).toBe(0);
  });

  it("leaves a declined task declined when it is approved while new work is paused", async () => {
    const { id } = task("Tidy lib/a.ts");
    patchImprovementTask(id, { dispatchState: "declined" });
    pauseDispatch(PROJECT, "u-admin");
    await dispatchApprovedTasks([id]);
    expect(getImprovementTask(id)!.dispatchState).toBe("declined");
  });

  it("asks again when the answer was lost or the question withdrawn, not while an answer is fresh or after a no", async () => {
    const { id } = task("Tidy lib/a.ts");
    const deps = { planRunner: failing(), startAgent };
    block(id);
    await dispatchProject(PROJECT, deps);
    const [first] = open();
    answerOnly(first, "approve", new Date().toISOString());
    await dispatchProject(PROJECT, deps);
    expect(open()).toHaveLength(0);
    expect(getImprovementTask(id)!.dispatchState).toBe("blocked");

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ANSWER_SETTLES_MS + 1000 });
    try {
      for (let pass = 0; pass < 3; pass += 1) await dispatchProject(PROJECT, deps);
      expect(open()).toHaveLength(1);
      expect(open()[0].id).not.toBe(first.id);
      withdrawDecisionItem(open()[0].id);
      await dispatchProject(PROJECT, deps);
      expect(open()).toHaveLength(1);
      answerOnly(open()[0], "reject", new Date().toISOString());
      vi.setSystemTime(Date.now() + ANSWER_SETTLES_MS + 1000);
      await dispatchProject(PROJECT, deps);
      expect(open()).toHaveLength(0);
      expect(getImprovementTask(id)!.dispatchState).toBe("blocked");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a blocked task no pass may touch", () => {
  const about = (id: string, dedupeKey: string, ruleId: string) =>
    requestDecision({
      projectId: PROJECT,
      dedupeKey,
      title: "t",
      question: "q",
      context: "c",
      options: [{ id: "approve", label: "Yes", description: "d" }],
      ruleId,
      action: { type: "dispatch_tasks", taskIds: [id] }
    }).item;

  it("stays blocked when nothing was ever asked about it, or only a budget question was answered since a no", async () => {
    const never = task("Tidy lib/a.ts").id;
    const refused = task("Tidy lib/b.ts").id;
    for (const id of [never, refused]) patchImprovementTask(id, { dispatchState: "blocked" });
    answerOnly(about(refused, "one", "escalation"), "reject", new Date(Date.parse(LONG_AGO()) - 1000).toISOString());
    answerOnly(about(refused, "two", "spend"), "approve");
    await dispatchProject(PROJECT, { planRunner: failing(), startAgent });
    for (const id of [never, refused]) expect(getImprovementTask(id)!.dispatchState).toBe("blocked");
  });

  it("stays blocked while its question is open, whatever was answered before", async () => {
    const { id } = task("Tidy lib/a.ts");
    patchImprovementTask(id, { dispatchState: "blocked" });
    answerOnly(about(id, "one", "escalation"), "approve");
    about(id, "two", "escalation");
    const planRunner = failing();
    await dispatchProject(PROJECT, { planRunner, startAgent });
    expect(getImprovementTask(id)!.dispatchState).toBe("blocked");
    expect(planRunner).not.toHaveBeenCalled();
  });
});

describe("a start a person approved", () => {
  const guided = () => setPolicy("guided");

  it("is asked about again when it ended without a session, but not while the answer is fresh", async () => {
    guided();
    const { id } = task("Tidy lib/a.ts");
    const deps = { planRunner: failing(), startAgent };
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "asked" });
    const [first] = open();
    answerOnly(first, "approve", new Date().toISOString());
    await dispatchProject(PROJECT, deps);
    expect(open()).toHaveLength(0);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ANSWER_SETTLES_MS + 1000 });
    try {
      for (let pass = 0; pass < 3; pass += 1) await dispatchProject(PROJECT, deps);
    } finally {
      vi.useRealTimers();
    }
    expect(open()).toHaveLength(1);
    expect(open()[0].id).not.toBe(first.id);
    expect(open()[0].decision!.action).toEqual({ type: "dispatch_tasks", taskIds: [id] });
  });

  it("is not asked about while a budget question about the same task is open", async () => {
    guided();
    const { id } = task("Tidy lib/a.ts");
    const { item: spend } = requestDecision({
      projectId: PROJECT,
      dedupeKey: `spend:${id}:day`,
      title: "Over budget",
      question: "q",
      context: "c",
      options: [{ id: "approve", label: "Yes", description: "d" }],
      ruleId: "spend",
      action: { type: "dispatch_tasks", taskIds: [id] }
    });
    expect(await dispatchProject(PROJECT, { planRunner: failing(), startAgent })).toMatchObject({ status: "asked", decisionIds: [spend.id] });
    expect(open()).toHaveLength(1);
  });
});

/** Questions about starting tasks; a plan may ask on its own. */
const starts = () => open().filter((item) => item.decision!.action.type === "dispatch_tasks");
type Answers = "person" | "operator" | "delegate" | "no recorded kind";
const approve = async (item: AttentionItem, by: Answers = "person") => {
  if (by === "no recorded kind") {
    answerOnly(item, "approve", new Date().toISOString());
    const answered = getAttentionItem(item.id)!;
    const { answeredByKind: _kind, ...answer } = answered.decision!.answer!;
    void _kind;
    await runDecisionContinuation({ ...answered, decision: { ...answered.decision!, answer } }, item.decision!.options.find((option) => option.id === "approve")!, undefined, admin);
  } else {
    const user = by === "operator" ? { id: "u-operator" } : by === "delegate" ? inviteUser("delegate@t.invalid", "admin") : admin;
    // The operator is no member of this test project, and only a member or an administrator may answer.
    const membership = JSON.stringify({ id: "pm-operator", projectId: PROJECT, userId: user.id });
    if (by === "operator") getDb().prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('project_member', 'pm-operator', ?, ?, ?)").run(membership, "2026-12-25T00:00:00.000Z", "2026-12-25T00:00:00.000Z");
    if (by === "delegate") getDb().prepare("UPDATE records SET json = json_set(json, '$.kind', 'delegate') WHERE type = 'user' AND id = ?").run(user.id);
    expect(await answerDecision({ itemId: item.id, user, optionId: "approve" })).toMatchObject({ ok: true });
    expect(getAttentionItem(item.id)!.decision!.answer!.answeredByKind).toBe(by);
  }
  await waitForPlanningForTests();
};
const later = async (work: () => Promise<unknown>) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ANSWER_SETTLES_MS + 1000 });
  try {
    await work();
  } finally {
    vi.useRealTimers();
  }
};
/** The planner of approved work and of later passes; how many tasks each plan covered. */
function planner(answer: (input: ClaudeOneShotInput, tasks: number) => ClaudeOneShotResult) {
  const plans: number[] = [];
  const planRunner = async (input: ClaudeOneShotInput) => {
    if (input.usageSource !== "plan") return { ok: false as const, code: "claude_error" as const, reason: "no consult" };
    const tasks = [...input.prompt.matchAll(/^Task \S+ \(/gm)].length;
    plans.push(tasks);
    return answer(input, tasks);
  };
  vi.mocked(runClaudeOneShot).mockImplementation(planRunner);
  return { plans, deps: { planRunner, startAgent } };
}
const broken = { ok: false as const, code: "claude_error" as const, reason: "The planner broke." };
const planOf = (changedPaths: string[]) => ({ ok: true as const, text: JSON.stringify({ summary: "Do it", steps: ["Work"], newRepositories: [], filesToModify: 1, changedPaths, testSuites: 1, assumptions: [] }) });

describe("approving a start that keeps failing", () => {
  it("reaches the failure limit; only Try again clears the count", async () => {
    setPolicy("guided");
    const { id } = task("Tidy lib/a.ts");
    const { plans, deps } = planner(() => broken);
    const max = loadPolicy(PROJECT).rules.escalation.maxFailures;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      for (let failed = 1; failed <= max; failed += 1) {
        await dispatchProject(PROJECT, deps);
        expect(starts()[0].title).not.toContain("Work keeps failing");
        await approve(starts()[0]);
        expect(plans).toHaveLength(failed);
        expect(getImprovementTask(id)!.dispatchAttempts).toBe(failed);
        expect(failureCount("task", id)).toBe(failed);
        vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      }
      await dispatchProject(PROJECT, deps);
      expect(starts()).toHaveLength(1);
      expect(starts()[0].title).toContain("Work keeps failing");
      await approve(starts()[0]);
      expect(plans).toHaveLength(max + 1);
      expect(getImprovementTask(id)!.dispatchAttempts).toBe(1);
      expect(failureCount("task", id)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the parts of an approved batch", () => {
  const capped = (stopReason: "budget" | "turns") => ({ ...broken, stopReason, costUsd: 5 });
  const many = planOf(Array.from({ length: 14 }, (_, index) => `lib/part-${index}.ts`));
  const batch = (first = "Tidy lib/a.ts", second = "Also tidy lib/a.ts") => [task(first).id, task(second).id];
  /** One question about both tasks is approved, and their common plan is split. */
  async function splitApproved(ids: string[], whole: ClaudeOneShotResult, part: ClaudeOneShotResult = planOf(["lib/a.ts"]), by?: Answers) {
    const used = planner((_input, tasks) => (tasks > 1 ? whole : part));
    await dispatchProject(PROJECT, used.deps);
    expect(starts()).toHaveLength(1);
    expect(starts()[0].decision!.action).toMatchObject({ taskIds: expect.arrayContaining(ids) });
    await approve(starts()[0], by);
    expect(used.plans).toEqual([2]);
    for (const id of ids) expect(getImprovementTask(id)).toMatchObject({ status: "queued", planAlone: true });
    return used;
  }
  beforeEach(() => setPolicy("guided"));

  it.each([
    ["the $5 cap", capped("budget")],
    ["the 50-turn limit", capped("turns")],
    ["too many code areas", many]
  ])("start without another question after a split at %s", async (_name, whole) => {
    const ids = batch();
    const { plans, deps } = await splitApproved(ids, whole);
    await dispatchProject(PROJECT, deps);
    expect(starts()).toHaveLength(0);
    expect(plans[1]).toBe(1);
    expect(ids.map((id) => getImprovementTask(id)!.status).sort()).toContain("testing");
  });

  it("ask when they changed since the question, when a task names a hard stop, and for a task that was not in it", async () => {
    const [changed, flagged] = batch();
    const { plans, deps } = await splitApproved([changed, flagged], capped("budget"));
    patchImprovementTask(changed, { reflectionText: "Also delete the old one." });
    patchImprovementTask(flagged, { askBeforeStart: { reason: "It names a safety topic.", categories: ["policy_change"] } });
    task("Tidy lib/other.ts");
    await dispatchProject(PROJECT, deps);
    expect(plans).toHaveLength(1);
    expect(starts()).toHaveLength(1);
  });

  it.each(["operator", "delegate", "no recorded kind"] as const)("ask again when the batch was approved by: %s", async (by) => {
    const { plans, deps } = await splitApproved(batch(), capped("budget"), undefined, by);
    await dispatchProject(PROJECT, deps);
    expect(plans).toEqual([2]);
    expect(starts()).toHaveLength(1);
  });

  it("ask when the policy was saved since the answer, also when it is the same again", async () => {
    const { plans, deps } = await splitApproved(batch(), capped("budget"));
    setPolicy("autonomous", { taskDispatch: { application_update: { mode: "ask" } } });
    setPolicy("guided");
    await dispatchProject(PROJECT, deps);
    expect(plans).toEqual([2]);
    expect(starts()).toHaveLength(1);
  });

  it.each([
    ["the owners' notes", { ownerNotes: ["Also rotate the API key."] }],
    ["the reflection", { reflectionText: "Someone should rotate the API key." }],
    ["what the owners said about a larger plan", { askPlanApproval: { reasons: ["r"], concerns: ["Rotate the API key first."] } }]
  ])("ask when a hard stop is only in %s, already when the question was raised", async (_name, patch) => {
    const ids = batch();
    for (const id of ids) patchImprovementTask(id, patch);
    const { plans, deps } = await splitApproved(ids, capped("budget"));
    await dispatchProject(PROJECT, deps);
    expect(plans).toEqual([2]);
    expect(starts()).toHaveLength(1);
  });

  it("ask when they changed while the plan was written", async () => {
    const ids = batch();
    const { plans, deps } = planner((_input, tasks) => {
      for (const id of ids) patchImprovementTask(id, { priority: 77 });
      return tasks > 1 ? many : planOf(["lib/a.ts"]);
    });
    await dispatchProject(PROJECT, deps);
    await approve(starts()[0]);
    await dispatchProject(PROJECT, deps);
    expect(plans).toEqual([2]);
    expect(starts()).toHaveLength(1);
  });

  it.each([
    ["its text", "Purge the old data in lib/a.ts", undefined],
    ["why it always asks", "Tidy lib/a.ts", { reason: "It names a safety topic.", categories: ["policy_change"] }]
  ])("ask when a hard stop was there from the start, in %s", async (_name, title, askBeforeStart) => {
    const ids = [task(title).id, task("Also tidy lib/a.ts and rotate the API key").id];
    if (askBeforeStart) for (const id of ids) patchImprovementTask(id, { askBeforeStart });
    const { plans, deps } = await splitApproved(ids, capped("budget"));
    await dispatchProject(PROJECT, deps);
    expect(plans).toEqual([2]);
    expect(starts()).toHaveLength(1);
  });

  it("use the approval once: a part whose own plan fails is asked about", async () => {
    const ids = batch();
    const { plans, deps } = await splitApproved(ids, capped("budget"), broken);
    for (let pass = 0; pass < 3; pass += 1) await dispatchProject(PROJECT, deps);
    expect(plans).toEqual([2, 1, 1]);
    for (const id of ids) patchImprovementTask(id, { holdUntil: undefined });
    await dispatchProject(PROJECT, deps);
    expect(plans).toEqual([2, 1, 1]);
    expect(starts()).toHaveLength(1);
  });

  it("carry no approval when the batch started by itself, not even one from an earlier start", async () => {
    setPolicy("autonomous");
    const ids = batch();
    for (const id of ids) patchImprovementTask(id, { startApproval: { text: textsOf([getImprovementTask(id)!])[id], by: "person", policy: policyVersion(PROJECT) } });
    const { deps } = planner(() => capped("budget"));
    await dispatchProject(PROJECT, deps);
    for (const id of ids) {
      expect(getImprovementTask(id)!.planAlone).toBe(true);
      expect(getImprovementTask(id)!.startApproval).toBeUndefined();
    }
  });
});

describe("what an approved start is compared with", () => {
  const design = { record: "docs/decisions/1.md", fromTaskId: "it-1", slice: 1, title: "Part one" };
  it.each<[string, Partial<ImprovementTask>]>([
    ["type", { type: "scaffolding_update" }],
    ["priority", { priority: 1 }],
    ["description", { description: "x" }],
    ["proposedChange", { proposedChange: "x" }],
    ["reflectionText", { reflectionText: "x" }],
    ["ownerNotes", { ownerNotes: ["x"] }],
    ["designFirst", { designFirst: true }],
    ["design", { design }],
    ["askBeforeStart", { askBeforeStart: { reason: "x", categories: [] } }],
    ["askPlanApproval", { askPlanApproval: { reasons: ["x"] } }]
  ])("covers %s", (_field, patch) => {
    const before = task("Tidy lib/a.ts");
    const approved = (item: ImprovementTask) => startIsApproved({ ...item, startApproval: approvalOf(item, { texts: textsOf([before]), by: "person", policy: policyVersion(PROJECT) }) });
    expect(approved(before)).toBe(true);
    expect(approved({ ...before, ...patch })).toBe(false);
  });

  it("finds a hard stop in the title of a design's part", () => {
    const part = { ...task("Tidy lib/a.ts"), design: { ...design, title: "Rotate the API key" } };
    expect(startIsApproved({ ...part, startApproval: approvalOf(part, { texts: textsOf([part]), by: "person", policy: policyVersion(PROJECT) }) })).toBe(false);
  });
});

describe("a start approved while new work is paused", () => {
  async function approvedInPause(by?: Answers) {
    setPolicy("guided");
    const { id } = task("Tidy lib/a.ts");
    const { plans, deps } = planner(() => planOf(["lib/a.ts"]));
    await dispatchProject(PROJECT, deps);
    patchImprovementTask(id, { dispatchAttempts: 1 });
    pauseDispatch(PROJECT, "u-admin");
    await approve(starts()[0], by);
    expect(plans).toHaveLength(0);
    expect(getImprovementTask(id)!.dispatchAttempts).toBe(1);
    resumeDispatch(PROJECT);
    return { id, plans, deps };
  }

  it("is carried out after the pause, without another question", async () => {
    const { id, plans, deps } = await approvedInPause();
    await dispatchProject(PROJECT, deps);
    expect(plans).toHaveLength(1);
    expect(starts()).toHaveLength(0);
    expect(getImprovementTask(id)!.status).toBe("testing");
  });

  it.each([
    ["the policy was saved", () => setPolicy("guided")],
    ["the task changed", (id: string) => void patchImprovementTask(id, { ownerNotes: ["Do more."] })],
    ["it was held for the budget since", (id: string) => (holdTasksForBudget(PROJECT, [id]), void patchImprovementTask(id, { holdUntil: undefined }))],
    ["a person closed and requeued it since", (id: string) => (updateImprovementTaskStatus(id, "rejected"), void updateImprovementTaskStatus(id, "queued"))]
  ])("does not start by itself when %s", async (_name, change) => {
    const { id, plans, deps } = await approvedInPause();
    change(id);
    await later(() => dispatchProject(PROJECT, deps));
    expect(plans).toHaveLength(0);
    expect(starts()).toHaveLength(1);
  });

  it.each(["operator", "delegate", "no recorded kind"] as const)("does not start by itself when it was approved by: %s", async (by) => {
    const { plans, deps } = await approvedInPause(by);
    await later(() => dispatchProject(PROJECT, deps));
    expect(plans).toHaveLength(0);
    expect(starts()).toHaveLength(1);
  });

  it.each(["spend", "rejected_plan", "gave_way"] as const)("keeps a hold of a task that is not blocked (%s), and clears it for a blocked one", async (holdReason) => {
    const waiting = task("Tidy lib/a.ts").id;
    const blocked = task("Tidy lib/b.ts").id;
    const hold = { holdUntil: new Date(Date.now() + 60 * 60_000).toISOString(), holdReason };
    patchImprovementTask(waiting, hold);
    patchImprovementTask(blocked, { ...hold, dispatchState: "blocked" });
    pauseDispatch(PROJECT, "u-admin");
    await dispatchApprovedTasks([waiting, blocked]);
    expect(getImprovementTask(waiting)).toMatchObject(hold);
    expect(getImprovementTask(blocked)!.holdUntil).toBeUndefined();
  });

  it("leaves a task alone that is being planned", async () => {
    const { id } = task("Tidy lib/a.ts");
    patchImprovementTask(id, { dispatchState: "planning" });
    pauseDispatch(PROJECT, "u-admin");
    await dispatchApprovedTasks([id]);
    expect(getImprovementTask(id)!.dispatchState).toBe("planning");
  });

  it("does not start when it was declined since", async () => {
    const { id, plans, deps } = await approvedInPause();
    declineTasks([id]);
    expect(getImprovementTask(id)!.startApproval).toBeUndefined();
    await dispatchProject(PROJECT, deps);
    expect(plans).toHaveLength(0);
  });
});

describe("an answer about work that changed since the question", () => {
  it("starts nothing, and the app asks about the work as it is now", async () => {
    setPolicy("guided");
    const { id } = task("Tidy lib/a.ts");
    const { plans, deps } = planner(() => planOf(["lib/a.ts"]));
    await dispatchProject(PROJECT, deps);
    const [first] = starts();
    patchImprovementTask(id, { ownerNotes: ["Do more."] });
    await approve(first);
    expect(plans).toHaveLength(0);
    expect(getAttentionItem(first.id)!.decision!.answer!.outcome).toContain("changed after the question was asked");
    await later(() => dispatchProject(PROJECT, deps));
    expect(starts()).toHaveLength(1);
    await approve(starts()[0]);
    expect(plans).toHaveLength(1);
  });

  it("does not leave a blocked task blocked, nor clear its failures", async () => {
    const { id } = task("Tidy lib/a.ts");
    const { deps, plans } = planner(() => broken);
    const max = loadPolicy(PROJECT).rules.escalation.maxFailures;
    patchImprovementTask(id, { dispatchAttempts: max });
    await dispatchProject(PROJECT, deps);
    patchImprovementTask(id, { ownerNotes: ["Do more."] });
    await approve(starts()[0]);
    expect(plans).toHaveLength(0);
    expect(getImprovementTask(id)).toMatchObject({ dispatchAttempts: max });
    expect(getImprovementTask(id)!.dispatchState).toBeUndefined();
    await dispatchProject(PROJECT, deps);
    expect(starts()).toHaveLength(1);
  });
});

describe("an agent that keeps failing to resume", () => {
  it("is asked about again after Try again, once, and not while the answer is fresh", async () => {
    const session = executingSession({ idle: false });
    const start = vi.fn(async () => ({ ok: false as const, reason: "Claude is not signed in" }));
    const max = loadPolicy(PROJECT).rules.escalation.maxFailures;
    const now = new Date(Date.now() + 10 * 60_000);
    const failAll = async () => {
      for (let attempt = 0; attempt <= max; attempt += 1) await recoverInterruptedSessions({ start, now });
    };
    await failAll();
    const [first] = open();
    answerOnly(first, "retry", new Date().toISOString());
    clearFailures("resume", session.id);
    await failAll();
    expect(open()).toHaveLength(0);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ANSWER_SETTLES_MS + 1000 });
    try {
      await failAll();
    } finally {
      vi.useRealTimers();
    }
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({ decision: { action: { type: "resume_session", sessionId: session.id } } });
    expect(open()[0].id).not.toBe(first.id);
  });
});

describe("an answer the agent never got", () => {
  function questionAbout(sessionId: string, kind: "accept" | "agent_question", endedAt = getSessionById(sessionId)!.agentTurn!.endedAt): AttentionItem {
    return requestDecision({
      projectId: PROJECT,
      dedupeKey: `${kind}:${sessionId}:${endedAt}`,
      title: "Finished?",
      question: "q",
      context: "c",
      options: [
        { id: kind === "accept" ? "keep_going" : "answer", label: "Say", description: "d", needsText: true },
        { id: "stop", label: "Stop", description: "d" }
      ],
      ruleId: kind === "accept" ? "session_acceptance" : "agent_question",
      membersOnly: true,
      action: kind === "accept" ? { type: "accept_work", sessionId } : { type: "agent_question", sessionId }
    }).item;
  }
  const outcomeOf = (item: AttentionItem) => getAttentionItem(item.id)!.decision!.answer!.outcome;

  it.each([
    ["accept", "keep_going"],
    ["agent_question", "answer"]
  ] as const)("leaves the %s question open again, each time", async (kind, optionId) => {
    const session = executingSession();
    const first = questionAbout(session.id, kind);
    await answerDecision({ itemId: first.id, user: admin, optionId, text: "Go on" });
    expect(outcomeOf(first)).toContain("The question is open again");
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({ title: first.title, detail: first.detail, membersOnly: true, decision: { action: first.decision!.action, options: first.decision!.options } });
    expect(open()[0].decision!.answer).toBeUndefined();
    expect(shownAdvice(open()[0])).toBe(first.recommendation);

    vi.mocked(startAgentInBackground).mockRejectedValueOnce(new Error("host is gone"));
    const second = open()[0];
    await answerDecision({ itemId: second.id, user: admin, optionId, text: "Go on" });
    expect(open()).toHaveLength(1);
    expect(open()[0].id).not.toBe(second.id);

    vi.mocked(startAgentInBackground).mockResolvedValueOnce({ ok: true, runtimeSessionId: "rs", alreadyRunning: false });
    await answerDecision({ itemId: open()[0].id, user: admin, optionId, text: "Go on" });
    expect(open()).toHaveLength(0);
  });

  it("asks nothing when the session has moved on since", async () => {
    const session = executingSession();
    const older = questionAbout(session.id, "accept", "2026-01-01T00:00:00.000Z");
    await answerDecision({ itemId: older.id, user: admin, optionId: "keep_going", text: "Go on" });
    expect(open()).toHaveLength(0);
    expect(outcomeOf(older)).toBe("Could not reach the agent: no agent in tests");
  });

  it("asks nothing when the session ended while the answer was sent", async () => {
    const session = executingSession();
    const first = questionAbout(session.id, "accept");
    vi.mocked(startAgentInBackground).mockImplementationOnce(async () => (transitionSessionStatus(session.id, "failed"), { ok: false, reason: "stopped" }));
    await answerDecision({ itemId: first.id, user: admin, optionId: "keep_going", text: "Go on" });
    expect(open()).toHaveLength(0);
  });

  it("shows the reopened question on the session", async () => {
    const session = executingSession();
    const run = ensureDeliveryRun(getSessionById(session.id)!)!;
    const first = questionAbout(session.id, "accept");
    updateRun(run.id, (fresh) => {
      for (const step of fresh.steps) fresh.states[step.id] = { status: step.id === "acceptance" ? "running" : "done", attempts: 1, rounds: 0, ...(step.id === "acceptance" ? { ref: { decisionId: first.id } } : {}) };
      fresh.status = "waiting";
    });
    expect(sessionStepSentence(getSessionById(session.id)!)).toContain("waiting for an answer");
    await answerDecision({ itemId: first.id, user: admin, optionId: "keep_going", text: "Go on" });
    expect(getAttentionItem(first.id)!.status).toBe("answered");
    expect(sessionStepSentence(getSessionById(session.id)!)).toContain("waiting for an answer");
  });
});

describe("a proposal whose change could not be applied", () => {
  it("is asked about again some time after the answer", () => {
    setPolicy("guided");
    const reviewer = makePlaybook({ projectId: PROJECT, name: "Reviewer" });
    const target = makePlaybook({ projectId: PROJECT, name: "Target" });
    const run = createPlaybookRun({ playbookId: reviewer.id, trigger: "manual" })!;
    const { created } = createProposalsFromReport(
      run,
      [{ playbookId: target.id, change: { field: "instructions", value: "Be even briefer." }, rationale: "Too long.", impact: 4, evidence: 4, risk: 1, effort: 1 }] as never,
      new Set([target.id])
    );
    expect(routeProposal(created[0])).toBe("asked");
    const [first] = open();
    answerOnly(first, "approve", new Date().toISOString());
    routeProposal(created[0]);
    expect(open()).toHaveLength(0);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ANSWER_SETTLES_MS + 1000 });
    try {
      routeProposal(created[0]);
      routeProposal(created[0]);
    } finally {
      vi.useRealTimers();
    }
    expect(open()).toHaveLength(1);
    expect(open()[0].id).not.toBe(first.id);
  });
});

describe("a workflow step that asks again", () => {
  const start = (key: string) => {
    installOwners();
    return startRun({ definition: customDefinition(reviewLoopSteps(0)), trigger: { kind: "manual", key }, title: "Test run" }).run;
  };
  const design = { status: "done" as const, outcome: "pass" as const, attempts: 1, rounds: 0, data: { confidence: "low" } };

  it.each([
    ["ask", ask],
    ["clarify", clarify],
    ["release outcome", releaseOutcome]
  ] as const)("%s: opens a new question after a reset, and one only", async (_name, handler) => {
    const run = start("k-handlers");
    const step = { ...run.steps.find((entry) => entry.id === "combine")!, needs: ["prepare"] };
    run.states.prepare = design as never;
    run.states.post_deploy = { ...design, outcome: "failed" } as never;
    const context = () => ({ run, step, state: { status: "waiting", attempts: 0, rounds: 0 }, deps: {}, bag: {}, thread: () => "", remember: () => undefined, now: new Date() }) as unknown as StepContext;
    const asked = async () => ((await handler(context())) as { ref: { decisionId: string } }).ref.decisionId;
    const first = await asked();
    expect(await asked()).toBe(first);
    answerOnly(getAttentionItem(first)!, "stop");
    const second = await asked();
    expect(second).not.toBe(first);
    expect(open().map((item) => item.id)).toEqual([second]);
  });

  it("escalates under a new question when its own was answered, and cancelling withdraws that one", async () => {
    const run = start("k-escalate");
    const own = requestDecision({
      projectId: PROJECT,
      dedupeKey: `workflow:${run.id}:combine:0`,
      title: "t",
      question: "q",
      context: "c",
      options: [{ id: "stop", label: "Stop", description: "d" }],
      ruleId: "escalation",
      action: { type: "workflow_step", runId: run.id, stepId: "combine" }
    }).item;
    answerOnly(own, "stop");
    const oneShot = ownerVerdicts({ architect: () => changes("Still wrong"), security: () => changes("Still wrong") });
    await advanceRun(run.id, { deps: { owner: { oneShot }, ownerDecide: async () => ({ decision: "ask", summary: "A person should choose." }) } });
    expect(getRun(run.id)!.status).toBe("waiting");
    expect(open()).toHaveLength(1);
    expect(open()[0].id).not.toBe(own.id);
    cancelRun(run.id, "u-admin");
    expect(open()).toHaveLength(0);
  });

  it("cancelling leaves a question that is not the workflow's own open", () => {
    const run = start("k-cancel");
    const { item } = requestDecision({
      projectId: PROJECT,
      dedupeKey: "plan:s-1",
      title: "t",
      question: "q",
      context: "c",
      options: [{ id: "approve", label: "Yes", description: "d" }],
      ruleId: "plan_approval",
      action: { type: "dispatch_tasks", taskIds: ["none"] }
    });
    updateRun(run.id, (fresh) => void (fresh.states.combine.ref = { decisionId: item.id }));
    cancelRun(run.id, "u-admin");
    expect(getAttentionItem(item.id)!.status).toBe("open");
  });
});
