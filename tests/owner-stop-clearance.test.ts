import { describe, expect, it } from "vitest";

import { changesGateCode, clearStopsByOwners, OWNER_CLEARABLE_STOPS, OWNER_TIGHTENING_STOPS } from "@/lib/autonomy/policy";
import { buildOwnerSystemPrompt, parseVerdict } from "@/lib/playbooks/owner-run";

const finding = (category: string, kind: "mentions_only" | "tightens" | "acts", bySecurity = true, reason = "It names the key only to redact it.") => ({ category, finding: kind, reason, bySecurity });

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

describe("stricter-only changes", () => {
  it("may be cleared for credentials, access and the intervention policy, never for deleting", () => {
    expect([...OWNER_TIGHTENING_STOPS].sort()).toEqual(["access", "credentials", "policy_change"]);
    expect([...OWNER_TIGHTENING_STOPS].every((stop) => OWNER_CLEARABLE_STOPS.has(stop))).toBe(true);
  });

  it("are cleared when the Security owner finds the plan only makes the thing stricter", () => {
    const stops = ["access", "policy_change", "credentials"] as const;
    const findings = stops.map((stop) => finding(stop, "tightens", true, "It removes other projects' read access; nothing becomes allowed."));
    expect(clearStopsByOwners(stops, findings)).toEqual({ cleared: [...stops], remaining: [] });
  });

  it("are not cleared for a plan that changes the gate code, unless Security finds the stop only mentioned", () => {
    expect(changesGateCode(["./lib/autonomy/dispatcher.ts"])).toBe(true);
    expect(changesGateCode(["lib/playbooks/policy-diff.ts", "docs/x.md"])).toBe(true);
    expect(changesGateCode(["lib/autonomy/dispatcher.test.ts", "lib/logging/logger.ts"])).toBe(false);
    const stricter = clearStopsByOwners(["policy_change"], [finding("policy_change", "tightens")], { changesGateCode: true });
    expect(stricter.cleared).toEqual([]);
    expect(stricter.remaining[0].why).toContain("decides when a person is asked");
    expect(clearStopsByOwners(["credentials"], [finding("credentials", "mentions_only")], { changesGateCode: true }).cleared).toEqual(["credentials"]);
  });

  it.each([
    ["a stricter deletion", ["deletion"], [finding("deletion", "tightens")], "stricter version of it still needs a person"],
    ["a stricter deletion that Security also calls a mention", ["deletion"], [finding("deletion", "mentions_only"), finding("deletion", "tightens", false)], "stricter version of it still needs a person"],
    ["payments", ["payments"], [finding("payments", "tightens")], "always needs a person"],
    ["a force push", ["history_rewrite"], [finding("history_rewrite", "tightens")], "always needs a person"],
    ["an agent asking for a human", ["agent_requested"], [finding("agent_requested", "tightens")], "always needs a person"],
    ["stricter by another owner only", ["access"], [finding("access", "tightens", false)], "did not confirm"],
    ["stricter by Security while another owner finds it acts", ["access"], [finding("access", "tightens"), finding("access", "acts", false)], "does it"],
    ["stricter by Security while Security also finds it acts", ["credentials"], [finding("credentials", "tightens"), finding("credentials", "acts")], "does it"],
    ["stricter without a reason", ["policy_change"], [finding("policy_change", "tightens", true, "  ")], "did not confirm"]
  ] as const)("do not clear %s", (_name, stops, findings, why) => {
    const result = clearStopsByOwners(stops, findings);
    expect(result.cleared).toEqual([]);
    expect(result.remaining[0].why).toContain(why);
  });
});

describe("an owner's findings on hard stops", () => {
  it("are read from the verdict: unknown categories are dropped, and a malformed finding counts as doing it", () => {
    const verdict = parseVerdict(
      JSON.stringify({
        decision: "approve",
        summary: "Fine.",
        hardStops: [
          { category: "credentials", finding: "mentions_only", reason: "Only redacts it." },
          { category: "made_up", finding: "mentions_only", reason: "x" },
          { category: "deletion", finding: "maybe", reason: "x" },
          { category: "access", finding: "acts" },
          { category: "access", finding: "loosens", reason: "x" },
          { category: "access", finding: "TIGHTENS", reason: "x" },
          { category: "policy_change", finding: "tightens", reason: "Adds a stop only." }
        ]
      })
    );
    const NONE = "The owner gave no usable finding or reason.";
    expect(verdict).toEqual({
      decision: "approve",
      summary: "Fine.",
      hardStops: [
        { category: "credentials", finding: "mentions_only", reason: "Only redacts it." },
        { category: "deletion", finding: "acts", reason: "x" },
        { category: "access", finding: "acts", reason: NONE },
        { category: "access", finding: "acts", reason: "x" },
        { category: "access", finding: "acts", reason: "x" },
        { category: "policy_change", finding: "tightens", reason: "Adds a stop only." }
      ]
    });
    expect(parseVerdict(JSON.stringify({ decision: "approve", summary: "Fine." }))).toEqual({ decision: "approve", summary: "Fine." });
  });

  it("are asked for in plan reviews, with the checklist", () => {
    const prompt = buildOwnerSystemPrompt("", { instructions: "" }, "plan_review");
    expect(prompt).toContain("`hardStops`");
    expect(prompt).toContain("If you cannot tell, it `acts`.");
    expect(prompt).toContain("Payments, force pushes and an agent asking for a human always reach a person");
    // What is never "stricter": reading or moving a credential, granting access, turning a check off, adding an exception.
    expect(prompt).toContain("It is never `tightens` when the plan reads, prints, stores, copies, rotates or moves a credential value (even to check that it is gone), grants anyone access, adds, removes or changes a person's account, membership or role, turns a check off, adds an exception or a switch that turns a protection off, or when any part loosens something");
  });
});

describe("findings that try to slip a stop through", () => {
  const clears = (security: unknown[], other: unknown[] = []) => {
    const parsed = (entries: unknown[], bySecurity: boolean) =>
      (parseVerdict(JSON.stringify({ decision: "approve", summary: "ok", hardStops: entries })) as { hardStops?: Array<{ category: string; finding: "mentions_only" | "tightens" | "acts"; reason: string }> }).hardStops?.map((f) => ({ ...f, bySecurity })) ?? [];
    return clearStopsByOwners(["access"], [...parsed(security, true), ...parsed(other, false)]).cleared;
  };
  const tightens = { category: "access", finding: "tightens", reason: "Closes the folders to other users." };

  it("an Architect's `acts` with a blank reason still keeps the stop", () => {
    expect(clears([tightens])).toEqual(["access"]);
    expect(clears([tightens], [{ category: "access", finding: "acts", reason: "  " }])).toEqual([]);
    expect(clears([tightens], [{ category: "access", finding: "acts" }])).toEqual([]);
  });

  it("an `acts` after many other entries still counts", () => {
    const filler = Array.from({ length: 12 }, () => ({ category: "credentials", finding: "mentions_only", reason: "x" }));
    expect(clears([tightens], [...filler, { category: "access", finding: "acts", reason: "It grants access." }])).toEqual([]);
  });

  it.each([
    ["a zero-width reason", { ...tightens, reason: "\u200b" }],
    ["a misspelt finding", { ...tightens, finding: "Tightens" }],
    ["a finding with a trailing space", { ...tightens, finding: "tightens " }],
    ["no finding", { category: "access", reason: "x" }]
  ])("Security's %s clears nothing", (_name, entry) => {
    expect(clears([entry])).toEqual([]);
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
