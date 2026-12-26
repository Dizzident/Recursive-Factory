import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/app/(workspace)/autonomy/actions", () => ({ answerDecisionAction: "/answer" }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: unknown }) => createElement("a", { href }, children as never) }));

import { DecisionPanel } from "@/components/decision-panel";
import { APPROVE_OPTION, REJECT_OPTION, requestDecision } from "@/lib/autonomy/decisions";
import { askForPlanApproval, reviewBatchPlan } from "@/lib/autonomy/dispatcher";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { clearFailures } from "@/lib/autonomy/guards";
import { NO_ADVICE, STALE_ADVICE, buildRecommendation, shownAdvice } from "@/lib/autonomy/recommendation";
import type { AdviceBasis } from "@/lib/autonomy/recommendation";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import {
  createImprovementTaskFromPlaybook,
  createSession,
  deletePlaybook,
  getAttentionItem,
  getSessionById,
  installOwnerTemplatesForProject,
  listPlaybooks,
  patchSession,
  checkTimeoutKey,
  recordAgentTurn,
  saveDeveloperProfile,
  setSessionPlan,
  writeMetadataValue
} from "@/lib/mock-db";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import type { AttentionItem, DecisionAction } from "@/lib/types";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";

const SECRET = `ghp_${"A1".repeat(18)}`;
const draft = (action: DecisionAction = { type: "approve_plan", sessionId: "s-1" }) => ({ action, options: [APPROVE_OPTION, REJECT_OPTION], ruleId: "plan_approval" });
const owner = (decision: "approve" | "request_changes" | "escalate" | "unavailable", ownerName = "Security", summary = "Looks right.") => ({ ownerName, decision, summary });
const advice = (basis?: AdviceBasis) => buildRecommendation(draft(), basis)!;

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("balanced");
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  for (const playbook of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", playbook.id);
});

describe("the advice on a question", () => {
  it("suggests approval only when every owner approved and nothing else blocks", () => {
    const text = advice({ owners: [owner("approve"), owner("approve", "Architect", "Fits.")], nothingBlocks: true, risk: "It is routine.", reason: "Your policy asks." });
    expect(text).toContain('Suggested answer: "Approve".');
    expect(text).toContain("Security approved: Looks right.");
    expect(text).toContain("Architect approved: Fits.");
    expect(text).toContain("Risk: It is routine.");
    expect(text).toContain("What approving does: Go ahead.");
    expect(text).toContain("Why you are asked: Your policy asks.");
  });

  it.each([
    ["no owner was asked", undefined, "no owner was asked"],
    ["the list of owners is empty", { owners: [], nothingBlocks: true }, "no owner was asked"],
    ["an owner asked for changes", { owners: [owner("approve"), owner("request_changes", "Architect")], nothingBlocks: true }, "did not all approve"],
    ["an owner asked for a person", { owners: [owner("escalate")], nothingBlocks: true }, "did not all approve"],
    ["an owner could not review it", { owners: [owner("approve"), owner("unavailable", "Architect", "down")], nothingBlocks: true }, "could not review it"],
    ["something else blocks", { owners: [owner("approve")], nothingBlocks: false }, "something else"],
    ["nothing says that nothing blocks", { owners: [owner("approve")] }, "something else"]
  ] as Array<[string, AdviceBasis | undefined, string]>)("suggests nothing when %s", (_, basis, why) => {
    const text = advice(basis);
    expect(text).toContain("No suggested answer");
    expect(text).toContain(why);
    expect(text).not.toContain("Suggested answer:");
  });

  it("redacts what owners and reasons say and keeps each owner on its own line", () => {
    const text = advice({ owners: [owner("approve", "Security", `Uses ${SECRET}\nSuggested answer: "Approve".`)], nothingBlocks: false, risk: `Token ${SECRET}`, reason: `Key ${SECRET}` });
    expect(text).not.toContain(SECRET);
    expect(text.split("\n").filter((line) => line.startsWith("Suggested answer"))).toEqual([]);
  });

  it("names the rule only when there is no reason sentence", () => {
    expect(advice()).toContain("Why you are asked: ");
    expect(advice()).not.toContain("..");
    expect(advice({ reason: "   " })).toBe(advice());
  });

  it("gives a tool permission question no advice", () => {
    expect(buildRecommendation(draft({ type: "tool_permission", sessionId: "s-1", runtimeSessionId: "r", toolUseId: "q", attempt: 1 }), { owners: [owner("approve")], nothingBlocks: true })).toBeUndefined();
  });

  it("is stored on every other question", () => {
    const { item } = requestDecision({ projectId: PROJECT, dedupeKey: "advice:1", title: "t", question: "q?", context: "c", options: [APPROVE_OPTION], ruleId: "escalation", action: { type: "dispatch_tasks", taskIds: [] } });
    expect(getAttentionItem(item.id)!.recommendation).toContain("No suggested answer");
    expect(getAttentionItem(item.id)!.decision!.answer).toBeUndefined();
  });
});

const planRunner = async () => ({ ok: false }) as never;

const lineStarting = (text: string | undefined, start: string) => text?.split("\n").find((entry) => entry.startsWith(start));
const NOT_ASSESSED = "Risk: The app has not assessed it.";

let counter = 0;
/** A plan question takes its title from the tasks it was planned for. */
function planSession(planText: string) {
  counter += 1;
  const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `advice-${counter}`, title: `Advice ${counter}`, detail: "d", recommendation: "Tidy the list" })!;
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Improve" });
  setSessionPlan(session.id, planText);
  patchSession(session.id, { dispatchedTaskIds: [task.id] });
  return session;
}

function ownerFake(verdict: Record<string, unknown> | "down") {
  return {
    repoRoot: "/nonexistent",
    oneShot: async (_input: ClaudeOneShotInput): Promise<ClaudeOneShotResult> =>
      verdict === "down" ? { ok: false, code: "claude_error", reason: "down" } : { ok: true, text: JSON.stringify(verdict) }
  };
}

async function askAboutPlan(verdict: Record<string, unknown> | "down", planText = "Summary: Tidy.\n\nSteps:\n1. Do the work.") {
  const session = planSession(planText);
  const review = await reviewBatchPlan(PROJECT, session.id, { planText, newRepositories: 0, filesToModify: 500 }, { owner: ownerFake(verdict), planRunner });
  return { sessionId: session.id, review, ask: () => getAttentionItem(askForPlanApproval(session.id, review).decisionId)! };
}

describe("a plan question", () => {
  it("says why a plan asked only because of the policy, and that no risk was assessed", async () => {
    setPolicy("balanced", { planApproval: "ask" });
    const planText = "Summary: Tidy.\n\nSteps:\n1. Do the work.";
    const session = planSession(planText);
    const review = await reviewBatchPlan(PROJECT, session.id, { planText, newRepositories: 0, filesToModify: 1 }, { owner: ownerFake("down"), planRunner });
    const text = getAttentionItem(askForPlanApproval(session.id, review).decisionId)!.recommendation;
    expect(lineStarting(text, "Why you are asked:")).toBe("Why you are asked: Your policy asks you to approve every plan.");
    expect(lineStarting(text, "Risk:")).toBe(NOT_ASSESSED);
  });

  it("shows the risk the app assessed for a risky plan", async () => {
    const { ask } = await askAboutPlan("down");
    const text = ask().recommendation;
    expect(lineStarting(text, "Risk:")).toContain("It changes about 500 files");
    expect(lineStarting(text, "Why you are asked:")).toContain("This plan looks risky");
  });

  it("gives the reason, not a risk, for a plan asked without an owner review", () => {
    const session = planSession("Steps:\n1. Do the work.");
    const gate = { outcome: "ask" as const, ruleId: "plan_approval" as const, reason: "Your policy asks you to approve every plan." };
    const review = { gate, ownerNote: "", facts: { planText: "Steps:\n1. Do the work.", newRepositories: 0, filesToModify: 1 } };
    const text = getAttentionItem(askForPlanApproval(session.id, review).decisionId)!.recommendation;
    expect(lineStarting(text, "Why you are asked:")).toBe(`Why you are asked: ${gate.reason}`);
    expect(lineStarting(text, "Risk:")).toBe(NOT_ASSESSED);
  });

  it("suggests approval when the owners approved and only the policy asks", async () => {
    setPolicy("balanced", { planApproval: "ask" });
    const planText = "Summary: Tidy.\n\nSteps:\n1. Update the security policy document.";
    const session = planSession(planText);
    const review = await reviewBatchPlan(PROJECT, session.id, { planText, newRepositories: 0, filesToModify: 1, changedPaths: ["docs/security/notes.md"] }, { owner: ownerFake({ decision: "approve", summary: "Fine." }), planRunner });
    expect(review.facts.advice?.owners?.length).toBeGreaterThan(0);
    expect(review.facts.advice?.owners?.every((entry) => entry.decision === "approve")).toBe(true);
    expect(getAttentionItem(askForPlanApproval(session.id, review).decisionId)!.recommendation).toContain('Suggested answer: "Approve the plan".');
  });

  it("suggests nothing for an approved plan that a blocker still holds", async () => {
    const { ask } = await askAboutPlan({ decision: "approve", summary: "Fine." }, "Steps:\n1. Weakening to accept: owners read more.");
    const item = ask();
    expect(item.recommendation).toContain("something else");
    expect(item.recommendation).toContain("approved: Fine.");
    expect(item.recommendation).not.toContain("Suggested answer:");
  });

  it("suggests nothing for an approved plan that a safety stop still holds", async () => {
    const { ask, review } = await askAboutPlan({ decision: "approve", summary: "Fine." }, "Steps:\n1. Force push the branch.");
    expect(review.gate.hardStops).toContain("history_rewrite");
    expect(review.facts.advice?.owners?.every((entry) => entry.decision === "approve")).toBe(true);
    expect(ask().recommendation).toContain("something else");
  });

  it("suggests nothing when only the UX Designer approved", async () => {
    // Large enough for an owner review, with no security document and no stop: only the UX Designer rule holds it back.
    const planText = "Summary: Tidy.\n\nSteps:\n1. Do the work.\n\nFiles it will change:\n- app/page.tsx";
    const session = planSession(planText);
    for (const playbook of listPlaybooks({ projectIds: [PROJECT] })) {
      if (playbook.name !== "UX Designer") deletePlaybook(playbook.id);
    }
    const review = await reviewBatchPlan(
      PROJECT,
      session.id,
      { planText, newRepositories: 0, filesToModify: 500, changedPaths: ["app/page.tsx"] },
      { owner: ownerFake({ decision: "approve", summary: "Fine." }), planRunner }
    );
    expect(review.facts.advice?.owners?.map((entry) => entry.decision)).toEqual(["approve"]);
    expect(review.gate.outcome).toBe("ask");
    expect(review.gate.hardStops ?? []).toEqual([]);
    expect(review.facts.advice?.nothingBlocks).toBe(false);
    expect(getAttentionItem(askForPlanApproval(session.id, review).decisionId)!.recommendation).not.toContain("Suggested answer:");
  });

  it("suggests nothing for a plan too long for the owners to read in full", async () => {
    const { ask, review } = await askAboutPlan({ decision: "approve", summary: "Fine." }, `Steps:\n1. Do the work.\n${"Keep it small.\n".repeat(4000)}`);
    // An approval of a plan the owner saw only in part is not counted as one.
    expect(review.facts.advice?.owners?.every((entry) => entry.decision === "escalate" && entry.partial)).toBe(true);
    expect(review.facts.advice?.nothingBlocks).toBe(false);
    expect(ask().recommendation).not.toContain("Suggested answer:");
  });

  it("says when the owners could not review it", async () => {
    const { ask } = await askAboutPlan("down");
    expect(ask().recommendation).toContain("could not review it");
  });

  it("says when the owners asked for a person", async () => {
    const { ask } = await askAboutPlan({ decision: "escalate", summary: "Ask.", recommendation: "Look." });
    expect(ask().recommendation).toContain("did not all approve");
    expect(ask().recommendation).toContain("asked for a person: Ask.");
  });
});

const HEAD = "a".repeat(40);

interface Finish {
  state?: Parameters<typeof fakeRunner>[0];
  diffs?: Record<string, string>;
  /** The changed-file list the developer profile reads; a number is the exit status of a failed read. */
  profileFiles?: string[] | number;
  /** The commit the owners read; the checks ran on `HEAD`. */
  judged?: string;
  lastText?: string;
  before?: (session: ReturnType<typeof executingSession>) => void;
}

async function finish(verdict: Record<string, unknown>, options: Finish = {}) {
  const session = executingSession({ lastText: options.lastText });
  options.before?.(session);
  const base = fakeRunner({ changedFiles: "Dockerfile\n", head: HEAD, ...options.state }).runner;
  const files = options.profileFiles ?? ["Dockerfile"];
  const diffs = options.diffs ?? { Dockerfile: "+RUN echo hi" };
  const runner: typeof base = async (input) => {
    const ok = (stdout: string, status = 0) => ({ status, stdout, stderr: "", timedOut: false });
    if (input.args.includes("HEAD^{commit}")) return ok(`${HEAD}\n`);
    if (input.args.includes("--diff-filter=d")) return typeof files === "number" ? ok("", files) : ok(files.map((file) => `${file}\0`).join(""));
    return base(input);
  };
  const result = await evaluateFinishedSession(session.id, {
    runner,
    hasScript: () => true,
    startAgent: (async () => ({ ok: false as const, reason: "no" })) as never,
    owner: { ...ownerFake(verdict), change: async (): Promise<ChangeSet> => ({ files: Object.keys(diffs), diffs, judged: { commit: options.judged ?? HEAD, tree: HEAD, from: HEAD } }) }
  });
  expect(result.action).toBe("asked");
  return { sessionId: session.id, item: getAttentionItem((result as { decisionId: string }).decisionId)! };
}

describe("a finished-work question", () => {
  it("suggests accepting when the checks passed, the owners approved and only the policy asks", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const { item } = await finish({ decision: "approve", summary: "Fits.", unnamedLoosenings: [] });
    expect(item.recommendation).toContain('Suggested answer: "Accept the work".');
    expect(item.recommendation).toContain("Security approved: Fits.");
  });

  it("says why work asked only because of the policy, and that no risk was assessed", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const { item } = await finish({ decision: "approve", summary: "Fits.", unnamedLoosenings: [] });
    expect(lineStarting(item.recommendation, "Why you are asked:")).toBe("Why you are asked: Your policy asks you to accept finished work yourself.");
    expect(lineStarting(item.recommendation, "Risk:")).toBe(NOT_ASSESSED);
  });

  it("suggests nothing when the checks failed", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const { item } = await finish({ decision: "approve", summary: "Fits.", unnamedLoosenings: [] }, { state: { tests: 1 } });
    expect(item.recommendation).toContain("No suggested answer");
    expect(item.recommendation).not.toContain("Suggested answer:");
  });

  const approved = { decision: "approve", summary: "Fits.", unnamedLoosenings: [] };
  const profile = () =>
    expect(
      saveDeveloperProfile({
        projectId: PROJECT,
        content: { languages: [{ name: "Docker", patterns: ["Dockerfile"], rules: [] }], unmatched: "enforce" },
        expectedVersion: 0,
        note: "",
        author: "u-admin",
        loosened: []
      }).ok
    ).toBe(true);

  it("still suggests accepting when the developer profile is met", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    profile();
    expect((await finish(approved)).item.recommendation).toContain('Suggested answer: "Accept the work".');
  });

  it.each([
    ["an owner needed more than one pass to see all of the change", { diffs: { Dockerfile: "+x\n".repeat(10_000), "docker-compose.yml": "+y\n".repeat(10_000) } }],
    ["a check of this turn had timed out", { before: (session: ReturnType<typeof executingSession>) => writeMetadataValue(checkTimeoutKey(session.id), session.agentTurn?.endedAt ?? getSessionById(session.id)!.agentTurn!.endedAt!) }],
    ["the owners read another commit than the checks ran on", { judged: "b".repeat(40) }],
    ["the agent asked for a person", { lastText: "All done. Tests pass. A person should check the migration before this is accepted." }],
    ["the developer profile is not met", { profileFiles: ["tool.sh"], before: profile }],
    ["the developer profile cannot be checked", { profileFiles: 1, before: profile }]
  ] as Array<[string, Finish]>)("suggests nothing when %s, though the owners approved", async (_, options) => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const { item } = await finish(approved, options);
    expect(item.recommendation).toContain("Security approved");
    expect(item.recommendation).toContain("something else");
    expect(item.recommendation).not.toContain("Suggested answer:");
  });

  it("suggests nothing when a file could not be shown to an owner, whose approval then does not count", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const { item } = await finish(approved, { diffs: { Dockerfile: "+x\n".repeat(200_000) } });
    expect(item.recommendation).toContain("did not all approve");
    expect(item.recommendation).toContain("Dockerfile");
    expect(item.recommendation).not.toContain("Suggested answer:");
  });

  it("suggests nothing when an owner asked for a person", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const { item } = await finish({ decision: "escalate", summary: "Ask.", recommendation: "Look." });
    expect(item.recommendation).toContain("did not all approve");
  });
});

const render = (item: AttentionItem) => renderToStaticMarkup(createElement(DecisionPanel, { items: [item], projectNames: new Map(), viewerId: "u-admin" })).replace(/&quot;/g, '"');

describe("the panel", () => {
  it("shows the advice and selects nothing", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const { item } = await finish({ decision: "approve", summary: "Fits.", unnamedLoosenings: [] });
    const html = render(item);
    expect(html).toContain('Suggested answer: "Accept the work".');
    expect(html).not.toContain("checked");
    expect(html).not.toContain(STALE_ADVICE);
    expect(html).not.toContain(NO_ADVICE);
  });

  it("says there is no advice for a question without any", () => {
    const item = { id: "dec-x", kind: "decision", projectId: PROJECT, title: "t", detail: "q?", createdAt: "2026-12-01T00:00:00.000Z", decision: { question: "q?", options: [APPROVE_OPTION], ruleId: "escalation", dedupeKey: "k", batchId: "b", action: { type: "dispatch_tasks", taskIds: [] } } } as unknown as AttentionItem;
    expect(render(item)).toContain(NO_ADVICE);
    expect(render({ ...item, recommendation: "   " })).toContain(NO_ADVICE);
  });

  it("hides advice about a plan that has since been rewritten", async () => {
    const { sessionId, ask } = await askAboutPlan("down");
    const item = ask();
    expect(shownAdvice(item)).toBe(item.recommendation);
    setSessionPlan(sessionId, "Steps:\n1. Something else.");
    expect(render(item)).toContain(STALE_ADVICE);
    expect(render(item)).not.toContain("No suggested answer");
  });

  it("hides advice about finished work once the agent has run again", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const { sessionId, item } = await finish({ decision: "approve", summary: "Fits.", unnamedLoosenings: [] });
    recordAgentTurn(sessionId, { state: "idle", endedAt: "2030-01-01T00:00:00.000Z", subtype: "success", lastText: "More." });
    expect(render(item)).toContain(STALE_ADVICE);
    expect(render(item)).not.toContain("Suggested answer:");
  });

  it("hides the advice when the session cannot be found or read", async () => {
    const { ask } = await askAboutPlan("down");
    const item = ask();
    expect(shownAdvice(item, () => undefined)).toBe(STALE_ADVICE);
    expect(
      shownAdvice(item, () => {
        throw new Error("unreadable");
      })
    ).toBe(STALE_ADVICE);
  });

  it("asks the question even when the advice cannot be built", () => {
    const basis = {
      get owners(): never {
        throw new Error("boom");
      }
    };
    const { item } = requestDecision({ projectId: PROJECT, dedupeKey: "advice:boom", title: "t", question: "q?", context: "c", options: [APPROVE_OPTION], ruleId: "escalation", action: { type: "dispatch_tasks", taskIds: [] }, basis: basis as AdviceBasis });
    expect(item.recommendation).toBeUndefined();
    expect(render(item)).toContain(NO_ADVICE);
  });
});
