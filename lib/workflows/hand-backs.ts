/**
 * What a delivery run's thread shows about one message, for the session reflection only
 * (lib/claude/session-reflection.ts). No review uses this file: it repeats the matching of `previousRound`
 * (lib/workflows/steps/delivery.ts) on purpose, so that review code stays in protected files, and
 * tests/workflows-hand-backs.test.ts keeps the two in step. Review code must not start importing it unless it is added
 * to `GATE_CODE_FILES` (lib/autonomy/policy.ts), which a person must accept.
 */
import type { StepDefinition, ThreadMessage } from "@/lib/workflows/types";

type Message = Pick<ThreadMessage, "kind" | "stepId" | "role">;

/** A review sent the work back. The checks step's own hand-back (merge the integration branch) is not a review. */
export function isReviewHandBack(steps: readonly StepDefinition[], message: Message): boolean {
  return (
    message.kind === "handback" &&
    steps.some((step) => (step.uses === "delivery.acceptance" || step.uses === "delivery.owner_review") && step.id === (message.stepId ?? ""))
  );
}

/** The developer's report of one finished turn, not what the develop step itself says ("The session is completed."). */
export function isDeveloperTurn(message: Message): boolean {
  return message.kind === "step" && message.stepId === "develop" && message.role.startsWith("developer (");
}
