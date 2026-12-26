import { generateSessionPlan } from "@/lib/claude/session-plan";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";

/** Writes one plan with the given runner, as the plan job and the dispatcher do. */
export function createSessionPlanForTests(
  projectId: string,
  runner: (input: ClaudeOneShotInput) => Promise<ClaudeOneShotResult>,
  revision: { rejectedPlan?: string; refinement?: string } = {}
) {
  return generateSessionPlan({ projectId, projectName: "P", prompt: "Change lib/a.ts", refinement: "", ...revision }, runner);
}
