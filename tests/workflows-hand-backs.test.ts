/** The reflection's copy of the thread matching must agree with the review's own `previousRound`. */
import { describe, expect, it } from "vitest";

import { isDeveloperTurn, isReviewHandBack } from "@/lib/workflows/hand-backs";
import { previousRound } from "@/lib/workflows/steps/delivery";
import { builtinDefinition } from "@/lib/workflows/store";
import { CHANGE_DELIVERY } from "@/lib/workflows/templates";
import type { StepDefinition, ThreadMessage } from "@/lib/workflows/types";
import { PROJECT } from "./autonomy-helpers";

const KINDS: ReadonlyArray<ThreadMessage["kind"]> = ["step", "note", "handback", "report"];
const RENAMED = "renamed_review";

/** The shipped steps plus an owner review under another name, as an edited workflow may have. */
function deliverySteps(): StepDefinition[] {
  const { steps } = builtinDefinition(PROJECT, CHANGE_DELIVERY)!;
  return [...steps, { ...steps.find((step) => step.uses === "delivery.owner_review")!, id: RENAMED }];
}

const message = (seq: number, fields: Pick<ThreadMessage, "kind" | "role" | "stepId">): ThreadMessage => ({
  id: `wm-${seq}`,
  runId: "wr-1",
  projectId: PROJECT,
  seq,
  summary: `Message ${seq}`,
  createdAt: "2026-12-26T00:00:00.000Z",
  ...fields
});

describe("the reflection's reading of a delivery thread", () => {
  it("finds a review hand-back exactly where previousRound finds a round", () => {
    const steps = deliverySteps();
    const answers = new Map<boolean, string[]>([[true, []], [false, []]]);
    for (const stepId of [...steps.map((step) => step.id), "no_such_step", undefined]) {
      for (const kind of KINDS) {
        const one = message(1, { kind, stepId, role: "Someone" });
        const found = isReviewHandBack(steps, one);
        expect(found, `${stepId} ${kind}`).toBe(previousRound(steps, [one]) !== undefined);
        answers.get(found)!.push(`${stepId} ${kind}`);
      }
    }
    expect(answers.get(true)).toEqual(expect.arrayContaining(["acceptance handback", "security_review handback", `${RENAMED} handback`]));
    expect(answers.get(false)).toEqual(expect.arrayContaining(["checks handback", "acceptance step", "no_such_step handback", "undefined handback"]));
  });

  it("finds a developer turn exactly where previousRound finds a reply", () => {
    const steps = deliverySteps();
    const back = message(1, { kind: "handback", stepId: "acceptance", role: "policy" });
    const answers = new Map<boolean, string[]>([[true, []], [false, []]]);
    for (const stepId of [...steps.map((step) => step.id), "no_such_step", undefined]) {
      for (const role of ["developer (s-1)", "developer", "developer s-1", "Architect", "a developer (s-1)"]) {
        for (const kind of KINDS) {
          const one = message(2, { kind, stepId, role });
          const turn = isDeveloperTurn(one);
          const round = previousRound(steps, [back, one])!;
          // A second hand-back starts a new round instead of answering the first.
          expect(turn, `${stepId} ${kind} ${role}`).toBe(round.replies.includes(one.summary));
          answers.get(turn)!.push(`${stepId} ${kind} ${role}`);
        }
      }
    }
    expect(answers.get(true)).toEqual(["develop step developer (s-1)"]);
    expect(answers.get(false)).toEqual(expect.arrayContaining(["develop step developer", "develop step developer s-1", "checks step developer (s-1)", "develop note developer (s-1)"]));
  });
});
