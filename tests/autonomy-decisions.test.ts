import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/background-runtime", () => ({
  startAgentInBackground: vi.fn(async () => ({ ok: true, runtimeSessionId: "rs-1", alreadyRunning: true }))
}));

import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { answerDecision, canAnswerDecision, requestDecision } from "@/lib/autonomy/decisions";
import type { DecisionDraft } from "@/lib/autonomy/decisions";
import { inviteUser } from "@/lib/mock-db";
import { applyPolicyChange, canChangePolicy, loadPolicy } from "@/lib/autonomy/policy-store";
import { getAttentionItem, getSessionById, listAutopilotAudit, resolveAttentionItem } from "./autonomy-db2";
import { PROJECT, executingSession } from "./autonomy-helpers";

const admin = { id: "u-admin", role: "admin" as const };
const power = { id: "u-power", role: "power_user" as const };
const standard = { id: "u-standard", role: "standard" as const };

function draft(overrides: Partial<DecisionDraft> = {}): DecisionDraft {
  const session = executingSession({ idle: false });
  return {
    projectId: PROJECT,
    dedupeKey: `accept:${session.id}:1`,
    title: "Review finished work",
    question: "Accept?",
    context: "Because.",
    options: [
      { id: "accept", label: "Accept", description: "Complete the session." },
      { id: "keep_going", label: "Keep going", description: "Send a note.", needsText: true },
      { id: "stop", label: "Stop", description: "Fail it." }
    ],
    ruleId: "session_acceptance",
    action: { type: "accept_work", sessionId: session.id },
    ...overrides
  };
}

beforeEach(() => {
  vi.mocked(startAgentInBackground).mockClear();
});

describe("decision requests", () => {
  it("creates an attention item of kind decision with question, options, rule and link", () => {
    const { item, created } = requestDecision(draft({ link: "/projects/p/sessions/s" }));
    expect(created).toBe(true);
    expect(item).toMatchObject({ kind: "decision", status: "open", projectId: PROJECT, link: "/projects/p/sessions/s" });
    expect(item.decision).toMatchObject({ question: "Accept?", ruleId: "session_acceptance" });
    expect(item.decision?.options).toHaveLength(3);
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ kind: "decision_requested", ruleId: "session_acceptance" });
  });

  it("never asks twice about the same thing, even after it was answered", async () => {
    const input = draft();
    const first = requestDecision(input);
    const again = requestDecision(input);
    expect(again).toMatchObject({ created: false });
    expect(again.item.id).toBe(first.item.id);
    await answerDecision({ itemId: first.item.id, user: admin, optionId: "stop" });
    expect(requestDecision(input)).toMatchObject({ created: false });
  });

  it("batches a project's decisions per day for digests and separately for immediate delivery", () => {
    const digest = requestDecision(draft({ dedupeKey: "a" }));
    const sameDay = requestDecision(draft({ dedupeKey: "b" }));
    expect(digest.item.decision?.batchId).toBe(sameDay.item.decision?.batchId);
    applyPolicyChange(PROJECT, { preset: "guided", overrides: { notifications: { delivery: "digest" } } }, "u-admin");
    expect(loadPolicy(PROJECT).rules.notifications.delivery).toBe("digest");
    applyPolicyChange(PROJECT, { preset: "guided", overrides: {} }, "u-admin");
    const one = requestDecision(draft({ dedupeKey: "c" }));
    const two = requestDecision(draft({ dedupeKey: "d" }));
    expect(one.item.decision?.batchId).not.toBe(two.item.decision?.batchId);
  });

  it("cannot be acknowledged or dismissed like information items", () => {
    const { item } = requestDecision(draft());
    expect(resolveAttentionItem(item.id, "dismissed", "u-admin")).toBeUndefined();
    expect(getAttentionItem(item.id)?.status).toBe("open");
  });
});

describe("answering decisions", () => {
  it("accepting finished work completes the session and records who decided", async () => {
    const input = draft();
    const { item } = requestDecision(input);
    const result = await answerDecision({ itemId: item.id, user: power, optionId: "accept" });
    expect(result).toMatchObject({ ok: true, alreadyAnswered: false });
    expect(getSessionById((input.action as { sessionId: string }).sessionId)?.status).toBe("completed");
    const answered = getAttentionItem(item.id)!;
    expect(answered.status).toBe("answered");
    expect(answered.decision?.answer).toMatchObject({ optionId: "accept", answeredByUserId: "u-power" });
    expect(answered.decision?.answer?.outcome).toMatch(/accepted/i);
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ kind: "decision_answered", actor: "u-power" });
  });

  it("is idempotent: a second answer returns the first and repeats nothing", async () => {
    const input = draft();
    const { item } = requestDecision(input);
    await answerDecision({ itemId: item.id, user: admin, optionId: "keep_going", text: "Please also add a test" });
    expect(startAgentInBackground).toHaveBeenCalledTimes(1);
    const second = await answerDecision({ itemId: item.id, user: admin, optionId: "stop" });
    expect(second).toMatchObject({ ok: true, alreadyAnswered: true });
    expect(startAgentInBackground).toHaveBeenCalledTimes(1);
    expect(getSessionById((input.action as { sessionId: string }).sessionId)?.status).toBe("executing");
    expect(getAttentionItem(item.id)?.decision?.answer?.optionId).toBe("keep_going");
    expect(listAutopilotAudit(PROJECT).filter((entry) => entry.kind === "decision_answered")).toHaveLength(1);
  });

  it("concurrent answers run the continuation once", async () => {
    const { item } = requestDecision(draft());
    const [a, b] = await Promise.all([
      answerDecision({ itemId: item.id, user: admin, optionId: "keep_going", text: "go" }),
      answerDecision({ itemId: item.id, user: power, optionId: "keep_going", text: "go" })
    ]);
    expect([a, b].filter((result) => result.ok && !result.alreadyAnswered)).toHaveLength(1);
    expect(startAgentInBackground).toHaveBeenCalledTimes(1);
  });

  it("sends a free-text answer to the agent with secrets redacted", async () => {
    const input = draft({ options: [{ id: "answer", label: "Answer", description: "x", needsText: true }, { id: "stop", label: "Stop", description: "y" }] });
    const session = executingSession({ idle: false });
    const { item } = requestDecision({ ...input, dedupeKey: "q", action: { type: "agent_question", sessionId: session.id } });
    expect(await answerDecision({ itemId: item.id, user: admin, optionId: "answer" })).toMatchObject({ ok: false, error: "text_required" });
    await answerDecision({ itemId: item.id, user: admin, optionId: "answer", text: "Use staging. key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" });
    const sent = vi.mocked(startAgentInBackground).mock.calls[0][0];
    expect(sent.sessionId).toBe(session.id);
    expect(sent.message).toContain("Use staging");
    expect(sent.message).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("enforces access in the function itself", async () => {
    const { item } = requestDecision(draft());
    const outsider = inviteUser("outsider@t.invalid", "standard");
    expect(canAnswerDecision(outsider, item)).toBe(false);
    expect(await answerDecision({ itemId: item.id, user: outsider, optionId: "accept" })).toEqual({ ok: false, error: "forbidden" });
    expect(await answerDecision({ itemId: item.id, user: admin, optionId: "bogus" })).toEqual({ ok: false, error: "invalid_option" });
    expect(await answerDecision({ itemId: "dec-missing", user: admin, optionId: "accept" })).toEqual({ ok: false, error: "not_found" });
    expect(getAttentionItem(item.id)?.status).toBe("open");
    expect(canAnswerDecision(standard, item)).toBe(true);
  });

  it("stopping marks the session failed", async () => {
    const input = draft();
    const { item } = requestDecision(input);
    await answerDecision({ itemId: item.id, user: admin, optionId: "stop" });
    expect(getSessionById((input.action as { sessionId: string }).sessionId)?.status).toBe("failed");
  });
});

describe("changing the policy is a hard stop", () => {
  it("only administrators and project power users may change it directly", () => {
    expect(canChangePolicy(admin, PROJECT)).toBe(true);
    expect(canChangePolicy(power, PROJECT)).toBe(true);
    expect(canChangePolicy(standard, PROJECT)).toBe(false);
    expect(canChangePolicy({ id: "u-power", role: "power_user" }, "p-nonexistent")).toBe(false);
  });

  it("a requested change waits for someone allowed to approve it", async () => {
    const { item } = requestDecision(draft({
      dedupeKey: "policy:1",
      ruleId: "hard_stop:policy_change",
      options: [{ id: "approve", label: "Approve", description: "x" }, { id: "reject", label: "Reject", description: "y" }],
      action: { type: "policy_change", patch: { preset: "autonomous", overrides: {} }, requestedByUserId: "u-standard" }
    }));
    expect(canAnswerDecision(standard, item)).toBe(false);
    expect(await answerDecision({ itemId: item.id, user: standard, optionId: "approve" })).toEqual({ ok: false, error: "forbidden" });
    expect(loadPolicy(PROJECT).label).toBe("balanced");
    await answerDecision({ itemId: item.id, user: admin, optionId: "approve" });
    expect(loadPolicy(PROJECT).label).toBe("autonomous");
  });

  it("an unknown preset in a requested change is not applied", async () => {
    const { item } = requestDecision(draft({
      dedupeKey: "policy:2",
      options: [{ id: "approve", label: "Approve", description: "x" }],
      action: { type: "policy_change", patch: { preset: "anything-goes" }, requestedByUserId: "u-power" }
    }));
    await answerDecision({ itemId: item.id, user: admin, optionId: "approve" });
    expect(loadPolicy(PROJECT).label).toBe("balanced");
  });
});
