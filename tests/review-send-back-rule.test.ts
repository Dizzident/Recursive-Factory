import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/background-runtime", () => ({
  startAgentInBackground: vi.fn(async () => ({ ok: true, runtimeSessionId: "rs-1", alreadyRunning: true }))
}));

import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { buildUnfinishedHandBackMessage } from "@/lib/autonomy/finished-work";
import { buildRestartMessage } from "@/lib/autonomy/recovery";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { buildProfileHandBackMessage, type ProfileItem } from "@/lib/developer-profile";
import { buildHandBackMessage } from "@/lib/integration-state";
import { buildOwnerHandBackMessage } from "@/lib/playbooks/owner-review";
import type { Session } from "@/lib/types";
import { PROJECT, executingSession } from "./autonomy-helpers";

// Short ideas the instruction must carry, not its wording.
const KEY_PHRASES = [/general rule/i, /your own change/i, /other cases of that rule/i, /fix and test them/i, /what you searched/i, /grants no permission/i];

function expectRule(message: string) {
  for (const phrase of KEY_PHRASES) expect(message).toMatch(phrase);
}

function expectNoRule(message: string) {
  for (const phrase of KEY_PHRASES) expect(message).not.toMatch(phrase);
}

const sentBack = (status: "conflict" | "checks_failed" | "changes_requested") =>
  ({ integrationState: { status, attempts: 1, message: "Detail.", reviewRequests: ["Security: Add the missing check."] } }) as unknown as Session;

describe("a review send-back asks for every case of the broken rule", () => {
  it("is in the owners' send-back", () => {
    expectRule(buildOwnerHandBackMessage(["Security: Add the missing check."]));
  });

  it("is in the send-back after the review of the merge", () => {
    expectRule(buildHandBackMessage("changes_requested", "- Security: Add the missing check."));
  });

  it("is repeated by the restart message of a session sent back by a review", () => {
    const message = buildRestartMessage(sentBack("changes_requested"));
    expect(message).toContain("Add the missing check.");
    expectRule(message);
  });

  it.each(["conflict", "checks_failed"] as const)("is not in the restart message after %s", (status) => {
    expectNoRule(buildRestartMessage(sentBack(status)));
  });
});

describe("other messages do not carry it", () => {
  it.each(["conflict", "checks_failed"] as const)("the %s hand-back", (kind) => {
    expectNoRule(buildHandBackMessage(kind, "Detail."));
  });

  it("the unfinished-work hand-back", () => {
    expectNoRule(buildUnfinishedHandBackMessage(["Tests failed."]));
  });

  it("the developer-profile hand-back", () => {
    const item = { id: "i1", kind: "require_tests", description: "Tests come with code." } as unknown as ProfileItem;
    expectNoRule(buildProfileHandBackMessage([item]));
  });

  it("a person's own keep-going note reaches the agent exactly as typed", async () => {
    const session = executingSession({ idle: false });
    const { item } = requestDecision({
      projectId: PROJECT,
      dedupeKey: `accept:${session.id}:1`,
      title: "Review finished work",
      question: "Accept?",
      context: "Because.",
      options: [{ id: "keep_going", label: "Keep going", description: "Send a note.", needsText: true }],
      ruleId: "session_acceptance",
      action: { type: "accept_work", sessionId: session.id }
    });
    vi.mocked(startAgentInBackground).mockClear();
    const note = "Only rename the button on the settings page";
    await answerDecision({ itemId: item.id, user: { id: "u-admin", role: "admin" }, optionId: "keep_going", text: note });
    expect(startAgentInBackground).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(startAgentInBackground).mock.calls[0][0];
    expect(sent.message).toBe(note);
    expectNoRule(sent.message ?? "");
  });
});
