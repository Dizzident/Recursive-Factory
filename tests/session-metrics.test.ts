import { describe, expect, it } from "vitest";

import { computeSessionSuccessRate, formatSessionSuccessRate } from "../lib/session-metrics";

const s = (...statuses: Array<"pending_input" | "refining" | "approved" | "executing" | "completed" | "failed">) =>
  statuses.map((status) => ({ status }));

describe("session success rate", () => {
  it("is null / dash with no sessions or none finished", () => {
    expect(computeSessionSuccessRate([])).toBeNull();
    expect(computeSessionSuccessRate(s("pending_input", "executing"))).toBeNull();
    expect(formatSessionSuccessRate(null)).toBe("—");
  });

  it("is 100% when all finished sessions completed", () => {
    expect(computeSessionSuccessRate(s("completed", "completed"))).toBe(100);
    expect(formatSessionSuccessRate(100)).toBe("100%");
  });

  it("is 0% when all finished sessions failed", () => {
    expect(computeSessionSuccessRate(s("failed"))).toBe(0);
    expect(formatSessionSuccessRate(0)).toBe("0%");
  });

  it("handles a mixed set", () => {
    const rate = computeSessionSuccessRate(s("completed", "completed", "failed"));
    expect(rate).toBeCloseTo(66.67, 1);
    expect(formatSessionSuccessRate(rate)).toBe("67%");
  });

  it("excludes unfinished sessions from the denominator", () => {
    expect(computeSessionSuccessRate(s("completed", "failed", "refining", "approved", "executing"))).toBe(50);
  });
});
