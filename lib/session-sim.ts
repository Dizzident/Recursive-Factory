import type { PlanSummary } from "@/lib/types";

export type { PlanSummary };

/**
 * Reads the action summary out of plans written by the old template generator.
 * Sessions planned by Claude store `planSummary` directly; this is the fallback for older records.
 */
export function parsePlanSummary(planText: string): PlanSummary {
  const repoMatch = planText.match(/create (\d+) repositor/i);
  const fileMatch = planText.match(/across (\d+) files?/i);
  const testMatch = planText.match(/run (\d+) validation test suite/i);
  return {
    createRepos: repoMatch ? Number(repoMatch[1]) : 0,
    modifyFiles: fileMatch ? Number(fileMatch[1]) : 0,
    runTests: testMatch ? Number(testMatch[1]) : 1
  };
}
