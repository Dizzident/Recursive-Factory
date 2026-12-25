import { describe, expect, it } from "vitest";

import { descriptionOverlap, DUPLICATE_OVERLAP, findDuplicate } from "@/lib/autonomy/task-similarity";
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

describe("descriptions that mention ip-", () => {
  it("matches two tasks that name the same instruction proposal", () => {
    const title = "Add a builder instruction (ip-10) to docs/security/builder-instructions.md";
    expect(descriptionOverlap(title, title.toUpperCase())).toBeGreaterThanOrEqual(DUPLICATE_OVERLAP);
  });

  // Each pair has "ip-" on one side only, so reading the word as an id would drop the score to 0.
  it.each([
    ["Log the ip-address of failed sign-ins", "Log the address of failed sign-ins", 0.75],
    ["Rate limit ip-based login attempts", "Rate limit the login attempts per account", 0.8],
    ["Restart the health check on ip-10-0-0-1", "Restart the health check on the worker", 0.75]
  ])("does not read an ordinary word or host name as an id: %s", (a, b, score) => {
    expect(descriptionOverlap(a, b)).toBe(score);
    expect(descriptionOverlap(b, a)).toBe(score);
  });

  const addRule = (id: string) => `Add a builder instruction (${id}) to docs/security/builder-instructions.md`;
  const MECHANISM = "Add a builder instruction mechanism so owners can add rules to docs/security/builder-instructions.md";

  it.each([
    ["two different proposals", addRule("ip-10"), addRule("ip-11")],
    ["a number that starts another", addRule("ip-1"), addRule("ip-10")],
    ["an upper-case id", addRule("IP-10"), addRule("ip-11")],
    ["an id on one side only", addRule("ip-10"), MECHANISM],
    ["different proposals sharing a task id", `${addRule("ip-10")} for it-5`, `${addRule("ip-11")} for it-5`],
    ["the same proposal with different session ids", `${addRule("ip-10")} from s-1`, `${addRule("ip-10")} from s-2`]
  ])("never matches %s", (_case, a, b) => {
    expect(descriptionOverlap(a, b)).toBe(0);
    expect(descriptionOverlap(b, a)).toBe(0);
  });

  it("still matches when one of several named proposals is shared", () => {
    expect(descriptionOverlap(`${addRule("ip-10")} with ip-11`, addRule("ip-10"))).toBeGreaterThanOrEqual(DUPLICATE_OVERLAP);
  });

  it("scores titles without ids by their words", () => {
    expect(descriptionOverlap("Show the waiting reason on the session page", "Show the waiting reason on the project list")).toBe(0.6);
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
