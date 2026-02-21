export interface PlanSummary {
  createRepos: number;
  modifyFiles: number;
  runTests: number;
}

export function buildSessionPlan(input: { prompt: string; refinement: string }): { planText: string; summary: PlanSummary } {
  const refinement = input.refinement || "No additional input provided.";
  const lower = `${input.prompt} ${input.refinement}`.toLowerCase();

  const createRepos = lower.includes("new repo") || lower.includes("new repository") ? 1 : 0;
  const modifyFiles = Math.max(3, Math.min(12, input.prompt.length % 10 + 3));
  const runTests = lower.includes("test") || lower.includes("coverage") ? 2 : 1;

  const planText = [
    `1. Confirm requirements from refinement notes: ${refinement}`,
    "2. Inspect existing project code and identify integration points.",
    `3. Implement required changes across ${modifyFiles} files${createRepos ? " and create 1 repository" : ""}.`,
    `4. Run ${runTests} validation test suite(s) and update documentation touchpoints.`
  ].join("\n");

  return {
    planText,
    summary: { createRepos, modifyFiles, runTests }
  };
}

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

export function sampleExecutionLogs(prompt: string): string[] {
  return [
    `[11:02:01] boot: session initialized`,
    `[11:02:03] refine: requirements locked for prompt "${prompt}"`,
    `[11:02:08] git: creating working branch codex/session-runner`,
    `[11:02:14] codegen: applying implementation patch`,
    `[11:02:22] tests: running targeted regression suite`,
    `[11:02:27] docs: updating markdown node index`,
    `[11:02:30] complete: awaiting final status transition`
  ];
}
