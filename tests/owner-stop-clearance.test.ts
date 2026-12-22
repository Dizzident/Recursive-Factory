import { describe, expect, it } from "vitest";

import { clearStopsByOwners, OWNER_CLEARABLE_STOPS } from "@/lib/autonomy/policy";
import { buildOwnerSystemPrompt, parseVerdict } from "@/lib/playbooks/owner-run";

const finding = (category: string, kind: "mentions_only" | "acts", bySecurity = true, reason = "It names the key only to redact it.") => ({ category, finding: kind, reason, bySecurity });

describe("which hard stops the owners may clear on a plan", () => {
  it("clears only credentials, deleting, access and the intervention policy", () => {
    expect([...OWNER_CLEARABLE_STOPS].sort()).toEqual(["access", "credentials", "deletion", "policy_change"]);
  });

  it("clears a stop the Security owner found is only mentioned", () => {
    expect(clearStopsByOwners(["credentials", "deletion"], [finding("credentials", "mentions_only"), finding("deletion", "mentions_only")])).toEqual({ cleared: ["credentials", "deletion"], remaining: [] });
  });

  it.each([
    ["a stop that always needs a person", ["history_rewrite"], [finding("history_rewrite", "mentions_only")], "always needs a person"],
    ["payments", ["payments"], [finding("payments", "mentions_only")], "always needs a person"],
    ["an agent asking for a human", ["agent_requested"], [finding("agent_requested", "mentions_only")], "always needs a person"],
    ["any owner finding that the plan does it", ["credentials"], [finding("credentials", "mentions_only"), finding("credentials", "acts", false)], "does it"],
    ["a finding from someone other than Security", ["access"], [finding("access", "mentions_only", false)], "did not confirm"],
    ["a finding without a reason", ["access"], [finding("access", "mentions_only", true, " ")], "did not confirm"],
    ["no finding for that stop", ["deletion"], [finding("credentials", "mentions_only")], "did not confirm"]
  ] as const)("does not clear %s", (_name, stops, findings, why) => {
    const result = clearStopsByOwners(stops, findings);
    expect(result.cleared).toEqual([]);
    expect(result.remaining[0].why).toContain(why);
  });
});

describe("an owner's findings on hard stops", () => {
  it("are read from the verdict, and entries without a known category, finding or reason are dropped", () => {
    const verdict = parseVerdict(
      JSON.stringify({
        decision: "approve",
        summary: "Fine.",
        hardStops: [
          { category: "credentials", finding: "mentions_only", reason: "Only redacts it." },
          { category: "made_up", finding: "mentions_only", reason: "x" },
          { category: "deletion", finding: "maybe", reason: "x" },
          { category: "access", finding: "acts" }
        ]
      })
    );
    expect(verdict).toEqual({ decision: "approve", summary: "Fine.", hardStops: [{ category: "credentials", finding: "mentions_only", reason: "Only redacts it." }] });
    expect(parseVerdict(JSON.stringify({ decision: "approve", summary: "Fine." }))).toEqual({ decision: "approve", summary: "Fine." });
  });

  it("are asked for in plan reviews, with the checklist", () => {
    const prompt = buildOwnerSystemPrompt("", { instructions: "" }, "plan_review");
    expect(prompt).toContain("`hardStops`");
    expect(prompt).toContain("If you cannot tell, it `acts`.");
    expect(prompt).toContain("Payments, force pushes and an agent asking for a human always reach a person");
  });
});

describe("the Security owner's review area", () => {
  it("covers the policy engine and the rules that keep reviews in the workflows", async () => {
    const { SECURITY_TEMPLATE } = await import("@/lib/playbooks/owner-templates");
    const { matchesAny } = await import("@/lib/playbooks/ownership");
    for (const file of ["lib/autonomy/policy.ts", "lib/autonomy/policy-store.ts", "lib/autonomy/hard-stops.ts", "lib/playbooks/policy-diff.ts", "lib/workflows/templates.ts", "lib/workflows/loosening.ts"]) {
      expect(matchesAny(SECURITY_TEMPLATE.reviewPaths, file), file).toBe(true);
    }
  });
});
