import { describe, expect, it } from "vitest";

import { descriptionOverlap, findDuplicate } from "@/lib/autonomy/task-similarity";
import { buildReflectionPrompt, MAX_NEW_TASKS_FROM_IMPROVEMENT, selectNewImprovements } from "@/lib/claude/session-reflection";

describe("near-duplicate improvement tasks", () => {
  it.each([
    ["Decide whether the pending_input session status is still used", "Decide whether the 'pending_input' session status is still used"],
    ["Lint is not run by the finished-work checks, integration or CI", "Run lint in the finished-work checks and CI"],
    ["Owner refinement notes can reach the execution plan truncated mid-sentence", "Owner refinement notes can reach the session plan truncated."],
    ["Do not treat quoted phrases in an agent's final message as a request for a human", "Do not treat quoted agent-requested phrases as a request for a human."]
  ])("matches the same idea in other words: %s", (a, b) => {
    expect(findDuplicate(a, [{ description: b }])).toBeDefined();
  });

  it.each([
    ["Record security change from s-1240 in the security change log", "Record security change from s-1246 in the security change log"],
    ["Record security change from s-1240 in the security change log", "Record the security change in the security change log"],
    ["The Claude auto-update job runs npm install as root with the app's full environment", "Lists and counts do not refresh live"],
    ["Add a browser-level test for the feedback widget", "Persist outcome-check results and extend Report a problem"]
  ])("keeps different tasks apart: %s", (a, b) => {
    expect(findDuplicate(a, [{ description: b }])).toBeUndefined();
  });

  it("ignores descriptions too short to compare", () => {
    expect(descriptionOverlap("Fix it", "Fix it")).toBe(0);
  });
});

describe("what a reflection may add to the queue", () => {
  const idea = (description: string) => ({ type: "application_update" as const, description, proposedChange: description });

  it("drops what is already open or repeated, then keeps at most the limit", () => {
    const open = [{ description: "Run lint in the finished-work checks and CI" }];
    const result = selectNewImprovements(
      [
        idea("Lint is not run by the finished-work checks, integration or CI"),
        idea("Show the waiting reason on the session page"),
        idea("Show the waiting reason on the session page and list"),
        idea("Index the event log for replay")
      ],
      open,
      MAX_NEW_TASKS_FROM_IMPROVEMENT
    );
    expect(result.kept.map((item) => item.description)).toEqual(["Show the waiting reason on the session page"]);
    expect(result).toMatchObject({ duplicates: 2, overLimit: 1 });
  });

  it("tells the reflection its limit and what is already queued", () => {
    const prompt = buildReflectionPrompt({ status: "completed", initialPrompt: "x", plan: "y", type: "improvement" }, true, [{ description: "Index the event log for replay" }]);
    expect(prompt).toContain("at most 1 improvement:");
    expect(prompt).toContain("- Index the event log for replay");
    expect(buildReflectionPrompt({ status: "completed", initialPrompt: "x", plan: "y" }, true)).toContain("at most 3 improvements");
  });
});
