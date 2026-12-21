import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({
  scheduleSessionReflection: vi.fn(() => true)
}));

import { scheduleSessionReflection } from "@/lib/claude/session-reflection";
import { createSession, getSessionById, setSessionPlan, transitionSessionStatus } from "../lib/mock-db";
import { transitionSession } from "../lib/session-lifecycle";

function newSession(prompt: string) {
  return createSession({
    projectId: "p-recursive-core",
    userId: "u-admin",
    agentId: "a-fullstack",
    initialPrompt: prompt
  });
}

describe("session transitions", () => {
  it("marks the reflection pending when a session completes or fails", () => {
    const session = newSession("Implement test transition flow");
    setSessionPlan(session.id, "1. Plan created");

    const updated = transitionSessionStatus(session.id, "completed");
    expect(updated).toMatchObject({ status: "completed", reflectionStatus: "pending" });
    expect(updated?.reflectionData).toBeUndefined();
  });

  it("clears a previous reflection when the session ends again", () => {
    const session = newSession("Rerun");
    setSessionPlan(session.id, "1. Plan");
    transitionSessionStatus(session.id, "completed");
    transitionSessionStatus(session.id, "executing");
    transitionSessionStatus(session.id, "failed", { errorSummary: "Tests broke" });

    expect(getSessionById(session.id)).toMatchObject({ status: "failed", reflectionStatus: "pending" });
    expect(getSessionById(session.id)?.reflectionError).toBeUndefined();
    expect(getSessionById(session.id)?.plan).toContain("Failure: Tests broke");
  });

  it("runs the Session End hook only for terminal statuses", () => {
    vi.mocked(scheduleSessionReflection).mockClear();
    const session = newSession("Hook");
    setSessionPlan(session.id, "1. Plan");

    transitionSession(session.id, "executing");
    expect(scheduleSessionReflection).not.toHaveBeenCalled();

    transitionSession(session.id, "completed");
    expect(scheduleSessionReflection).toHaveBeenCalledWith(session.id);
  });
});
