import { afterEach, describe, expect, it, vi } from "vitest";

// Rule 5 of "One rule for every no" (decision 0066): the answer and its no are written in one transaction.
const stop = vi.hoisted(() => ({ writeNo: false }));
vi.mock("@/lib/must-ask/held-noes", async (original) => {
  const actual = await original<typeof import("@/lib/must-ask/held-noes")>();
  return {
    ...actual,
    writeNo: (...args: Parameters<typeof actual.writeNo>) => {
      if (stop.writeNo) throw new Error("the app stopped here");
      return actual.writeNo(...args);
    }
  };
});

import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { getAttentionItem } from "@/lib/mock-db";
import { readHeldNoes, readRefused } from "@/lib/must-ask/held-noes";
import { PROJECT, executingSession } from "./autonomy-helpers";

const PERSON = { id: "u-admin" };
const COMMIT = "c".repeat(40);

function question() {
  const session = executingSession();
  const { item } = requestDecision({
    projectId: PROJECT,
    ruleId: "owner_review",
    dedupeKey: `integration_review:${session.id}:${"d".repeat(40)}`,
    title: "Finished work waits for you before it is combined",
    context: "Own.",
    question: "Combine it?",
    options: [
      { id: "send_back", label: "Send it back", description: "" },
      { id: "keep_out", label: "Keep it out", description: "" }
    ],
    action: { type: "integration_review", sessionId: session.id, tree: "d".repeat(40), noYes: true, commit: COMMIT }
  });
  return { session, item };
}

function dayQuestion() {
  const session = executingSession();
  const { item } = requestDecision({
    projectId: PROJECT,
    ruleId: "owner_review",
    dedupeKey: `main_door:${PROJECT}:${"e".repeat(40)}`,
    title: "Changes wait for you",
    context: "Day.",
    question: "Should it be?",
    options: [
      { id: "undo-0", label: "Send it back", description: "" },
      { id: "later", label: "Not now", description: "" }
    ],
    action: { type: "record_only", topic: "main_door", main: "e".repeat(40), tip: "f".repeat(40), files: [], culprits: [], groups: [{ files: [], culprits: [], fingerprints: [], held: { sessionId: session.id, tree: "d".repeat(40), commit: COMMIT } }] }
  });
  return { session, item, option: "undo-0" };
}

describe("a person's answer and its no, written together", () => {
  afterEach(() => {
    stop.writeNo = false;
    vi.doUnmock("@/lib/autonomy/continuations");
    vi.resetModules();
  });

  it.each([
    ["a question of its own", () => ({ ...question(), option: "keep_out" })],
    ["the day's question", dayQuestion]
  ])("writes neither the answer nor its no when the app stops between the two, for %s", async (_kind, ask) => {
    const { item, option } = ask();
    stop.writeNo = true;
    await expect(answerDecision({ itemId: item.id, user: PERSON, optionId: option })).rejects.toThrow("the app stopped here");
    // The question is still open, to be answered again; nothing half written.
    expect(getAttentionItem(item.id)!.status).toBe("open");
    expect(readHeldNoes(PROJECT)).toEqual([]);
    expect(readRefused(PROJECT)).toEqual([]);
  });

  it.each([
    ["a question of its own", () => ({ ...question(), option: "keep_out", choice: "keep_out" })],
    ["the day's question", () => ({ ...dayQuestion(), choice: "send_back" })]
  ])("keeps the no with the answer, with who and when, when nothing after the answer was carried out, for %s", async (_kind, ask) => {
    const { session, item, option, choice } = ask();
    vi.doMock("@/lib/autonomy/continuations", () => ({
      runDecisionContinuation: () => {
        throw new Error("the app stopped after the answer");
      }
    }));
    expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: option })).toMatchObject({ ok: true });
    const answer = getAttentionItem(item.id)!.decision!.answer!;
    expect(answer.optionId).toBe(option);
    expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ sessionId: session.id, commit: COMMIT, by: PERSON.id, at: answer.answeredAt, decisionId: item.id })]);
    // The job too, for the integration worker to carry out (`carryOutPersonNoes`).
    expect(readHeldNoes(PROJECT)).toEqual([expect.objectContaining({ sessionId: session.id, commit: COMMIT, choice, asked: true })]);
  });
});
